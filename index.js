const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { PassThrough } = require('node:stream');
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  EmbedBuilder,
  GatewayIntentBits,
  Partials,
  ActivityType,
  Routes,
} = require('discord.js');
const {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} = require('@discordjs/voice');
const ffmpegPath = require('ffmpeg-static');
const ytdlp = require('youtube-dl-exec');
const { getDetails: getSpotifyDetails, getPreview: getSpotifyPreview } = require('spotify-url-info')(fetch);
const config = require('./config');

const prefix = '-';
// Each guild owns an independent connection, player, queue, and recovery state.
const guildQueues = new Map();
const guildQueueInitializations = new Map();
let ytdlpUpdatePromise = null;
let presenceTimer = null;
// Resolve queued YouTube targets serially so long playlists are prepared ahead
// without creating a burst of extractor requests across guilds.
let resolutionTail = Promise.resolve();
let nextPrefetchAt = 0;
const playableAttachmentExtensions = new Set([
  '.aac', '.flac', '.m4a', '.mkv', '.mov', '.mp3', '.mp4', '.ogg', '.opus', '.wav', '.webm', '.wma',
]);
const discordAttachmentHosts = new Set(['cdn.discordapp.com', 'media.discordapp.net']);
const maxCookieUploadSize = 2 * 1024 * 1024;

function readTestingMode() {
  try {
    return JSON.parse(fs.readFileSync(config.botModeStatePath, 'utf8')).testing === true;
  } catch {
    return false;
  }
}

let testingMode = readTestingMode();

function writeTestingMode() {
  try {
    fs.writeFileSync(config.botModeStatePath, JSON.stringify({ testing: testingMode }, null, 2));
  } catch (error) {
    console.error('[MODE] Could not persist testing mode:', errorText(error));
  }
}

function readLastYtdlpUpdateAttempt() {
  try {
    return JSON.parse(fs.readFileSync(config.maintenanceStatePath, 'utf8')).lastYtdlpUpdateAttempt || 0;
  } catch {
    return 0;
  }
}

let lastYtdlpUpdateAttempt = readLastYtdlpUpdateAttempt();

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function errorText(error) {
  return [error?.message, error?.stderr, error?.cause?.message].filter(Boolean).join('\n');
}

function isExpectedPipeError(error) {
  return ['EPIPE', 'EOF', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error?.code) ||
    /write epipe|premature close|broken pipe/i.test(errorText(error));
}

function isPermanentMediaError(error) {
  return /private video|video unavailable|video is not available|removed by the uploader|copyright|members-only|unsupported url|invalid url/i.test(errorText(error));
}

function suggestsYtdlpUpdate(error) {
  return /signature|nsig|extractor|player response|requested format is not available|unable to extract/i.test(errorText(error));
}

function isCookieError(error) {
  return /cookie|log[ -]?in|sign in|authentication|account.*required|confirm you('| a)re not a bot|po token|page needs to be reloaded/i.test(errorText(error));
}

function isCookieRejectionError(error) {
  return /cookies? (?:are|is|have been) (?:expired|invalid|rejected)|invalid cookies?|expired cookies?|authentication cookies? (?:are|is|have been) (?:expired|invalid|rejected)|login session (?:has )?expired|session cookies? (?:are|is|have been) (?:expired|invalid|rejected)|sign in to confirm you('| a)re not a bot|confirm you('| a)re not a bot|page needs to be reloaded/i.test(errorText(error));
}

function cookieFileSignature() {
  try {
    const stat = fs.statSync(config.cookiesFilePath);
    return `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
  } catch {
    return null;
  }
}

function readCookieHealth() {
  try {
    return JSON.parse(fs.readFileSync(config.cookieHealthStatePath, 'utf8'));
  } catch {
    return {};
  }
}

let cookieHealth = readCookieHealth();

function writeCookieHealth() {
  try {
    fs.writeFileSync(config.cookieHealthStatePath, JSON.stringify(cookieHealth, null, 2));
  } catch (error) {
    console.error('[RECOVERY] Could not persist cookie health:', errorText(error));
  }
}

function cookiesAreUsable() {
  const signature = cookieFileSignature();
  if (!signature) return false;
  if (cookieHealth.unhealthySignature && cookieHealth.unhealthySignature !== signature) {
    console.log('[RECOVERY] A replacement cookies.txt was detected; cookies are active again.');
    cookieHealth = {};
    writeCookieHealth();
  }
  return cookieHealth.unhealthySignature !== signature;
}

function cookieStatus() {
  if (!cookieFileSignature()) return 'missing';
  return cookiesAreUsable() ? 'active' : 'expired';
}

function markCookiesUnhealthy(error) {
  const signature = cookieFileSignature();
  if (!signature) return;
  cookieHealth.unhealthySignature = signature;
  cookieHealth.lastFailure = new Date().toISOString();
  cookieHealth.lastError = errorText(error).slice(0, 500);
  writeCookieHealth();
  console.error('[RECOVERY] cookies.txt appears expired or rejected; public playback will fall back to cookie-free mode.');
}

async function notifyOwnerAboutCookieFailure() {
  if (cookieStatus() !== 'expired') return;
  if (cookieHealth.lastOwnerDmAt &&
      Date.now() - cookieHealth.lastOwnerDmAt < config.cookieWarningCooldown) return;
  cookieHealth.lastOwnerDmAt = Date.now();
  writeCookieHealth();
  try {
    const owner = await client.users.fetch(config.ownerUserId);
    await owner.send(
      '⚠️ **Grunko cookie check failed:** a YouTube download required authentication and the saved cookies were rejected. ' +
      'DM me `-cookies` with one fresh Netscape-format cookie file attached to replace them. Public-video fallback remains available.',
    );
    console.log('[RECOVERY] Sent the owner a private cookie-maintenance alert.');
  } catch (error) {
    console.error('[RECOVERY] Could not DM the owner about rejected cookies:', errorText(error));
  }
}

function validateCookieFile(content) {
  const text = String(content || '').replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/);
  const headerOk = lines.slice(0, 5).some((line) => /Netscape HTTP Cookie File/i.test(line));
  const cookieRows = lines.filter((line) =>
    line && (!line.startsWith('#') || line.startsWith('#HttpOnly_')) && line.split('\t').length >= 7);
  const youtubeRows = cookieRows.filter((line) => {
    const domain = line.split('\t')[0].replace(/^#HttpOnly_/, '').replace(/^\./, '').toLowerCase();
    return domain === 'youtube.com' || domain.endsWith('.youtube.com') ||
      domain === 'google.com' || domain.endsWith('.google.com');
  });
  if (!headerOk || !cookieRows.length || !youtubeRows.length) {
    return { valid: false, error: 'That file is not a valid Netscape-format YouTube cookie export.' };
  }
  return { valid: true, text, cookieCount: youtubeRows.length };
}

async function verifyYouTubeCookies() {
  if (!fs.existsSync(config.cookiesFilePath)) {
    return { ok: false, message: 'No cookie file is installed.' };
  }
  try {
    const info = await ytdlp(config.cookieVerificationUrl, {
      dumpSingleJson: true,
      skipDownload: true,
      noPlaylist: true,
      noWarnings: true,
      quiet: true,
      socketTimeout: 15,
      cookies: config.cookiesFilePath,
      ...youtubeChallengeOptions(),
    });
    if (!info?.id || Number(info.age_limit) < 18 || !Array.isArray(info.formats) || !info.formats.length) {
      throw new Error('The authentication test did not return playable age-restricted media formats.');
    }
    cookieHealth = {};
    writeCookieHealth();
    updateBotPresence();
    console.log('[COOKIE TEST] YouTube accepted the saved cookies for the authentication-required test video.');
    return { ok: true, message: 'YouTube accepted the cookies for an authentication-required video.' };
  } catch (error) {
    markCookiesUnhealthy(error);
    updateBotPresence();
    console.error('[COOKIE TEST] YouTube cookie verification failed:', errorText(error));
    return { ok: false, message: 'YouTube rejected the cookies during an authentication-required video check.' };
  }
}

async function sendPrivateCookieTestResult(message) {
  const result = await verifyYouTubeCookies();
  const resultText = result.ok
    ? `🩺 **Cookie test passed:** ${result.message} Full service is active.`
    : `⚠️ **Cookie test failed:** ${result.message} Public fallback remains active.`;
  if (!message.guild) return message.reply(resultText);
  try {
    await message.author.send(resultText);
    return logAndReply(message, '🩺 **Private cookie test complete:** I sent the result to Sparrow by DM.');
  } catch (error) {
    console.error('[COOKIE TEST] Could not DM the owner test result:', errorText(error));
    return logAndReply(message, '⚠️ I completed the private cookie test, but could not DM Sparrow the result.');
  }
}

async function handleOwnerDm(message) {
  if (message.author.id !== config.ownerUserId) return;
  const [rawCommand = ''] = message.content.trim().split(/\s+/);
  const command = rawCommand.toLowerCase().replace(/^-/, '');

  if (command === 'help' || command === 'h') {
    return message.reply(
      '🎛️ **Owner DM commands**\n' +
      '`cookies` + one attached Netscape cookie file -- replace and verify YouTube cookies\n' +
      '`cookiecheck` -- privately verify the installed cookies\n' +
      '`test` -- toggle owner-only testing mode',
    );
  }
  if (command === 'test') {
    testingMode = !testingMode;
    writeTestingMode();
    if (testingMode) {
      await Promise.all([...guildQueues.entries()].map(async ([guildId, state]) => {
        const activelyPlaying = state.playing && state.nowPlaying && state.current;
        if (!activelyPlaying) return destroyQueue(guildId);
        state.songs.length = 0;
        state.leaveAfterCurrent = true;
        await logAndSend(
          state.textChannel,
          `🧪 **Grunko is entering TESTING mode:** finishing **${state.nowPlaying.title}**, then leaving the voice channel.`,
        );
      }));
    } else {
      for (const state of guildQueues.values()) state.leaveAfterCurrent = false;
    }
    updateBotPresence();
    console.log(`[MODE] Testing mode ${testingMode ? 'enabled' : 'disabled'} by the owner.`);
    return message.reply(testingMode
      ? '🧪 **TESTING mode enabled:** only Sparrow can use server commands or summon me. Active songs will finish before I leave; idle sessions were closed.'
      : '🟢 **TESTING mode disabled:** normal public service is restored.');
  }
  if (command === 'cookiecheck' || command === 'checkcookies') return sendPrivateCookieTestResult(message);
  if (command !== 'cookies') {
    return message.reply('🎛️ Say `test` to toggle testing mode, `cookiecheck` to verify cookies, or DM `cookies` with one Netscape-format cookie file attached.');
  }
  if (message.attachments.size !== 1) {
    return message.reply('⚠️ Attach exactly one Netscape-format cookie file to the `cookies` message.');
  }

  const attachment = message.attachments.first();
  if (!Number.isFinite(attachment.size) || attachment.size <= 0 || attachment.size > maxCookieUploadSize) {
    return message.reply('⚠️ The cookie file must be non-empty and no larger than 2 MiB.');
  }
  let attachmentUrl;
  try {
    attachmentUrl = new URL(attachment.url);
  } catch {
    return message.reply('⚠️ That attachment does not have a valid download URL.');
  }
  if (attachmentUrl.protocol !== 'https:' || !discordAttachmentHosts.has(attachmentUrl.hostname.toLowerCase())) {
    return message.reply('⚠️ For safety, cookies must be attached directly to this Discord DM.');
  }

  let cookieText;
  try {
    const response = await fetch(attachmentUrl, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`Discord returned HTTP ${response.status}`);
    cookieText = await response.text();
  } catch (error) {
    console.error('[COOKIE DM] Could not download the owner cookie attachment:', errorText(error));
    return message.reply('⚠️ I could not download that attachment. Please attach it again.');
  }
  if (Buffer.byteLength(cookieText, 'utf8') > maxCookieUploadSize) {
    return message.reply('⚠️ The downloaded cookie file exceeds the 2 MiB safety limit.');
  }
  const validation = validateCookieFile(cookieText);
  if (!validation.valid) return message.reply(`⚠️ ${validation.error}`);

  try {
    fs.writeFileSync(config.cookiesFilePath, validation.text, { encoding: 'utf8', mode: 0o600 });
    cookieHealth = {};
    writeCookieHealth();
  } catch (error) {
    console.error('[COOKIE DM] Could not install the owner cookie attachment:', errorText(error));
    return message.reply('⚠️ The cookie file was valid, but I could not install it on the host.');
  }
  console.log(`[COOKIE DM] Installed a validated replacement cookie file containing ${validation.cookieCount} YouTube/Google records.`);
  const testResult = await verifyYouTubeCookies();
  if (testResult.ok) {
    return message.reply(
      `🛠️ **Cookies refreshed and verified:** installed ${validation.cookieCount} validated YouTube/Google records. Full service is active.`,
    );
  }
  return message.reply(
    `⚠️ **Cookies installed but verification failed:** installed ${validation.cookieCount} records, but YouTube rejected the authentication test. Public fallback remains active.`,
  );
}

async function updateYtdlp(reason = 'scheduled maintenance') {
  const now = Date.now();
  if (now - lastYtdlpUpdateAttempt < config.ytdlpUpdateCooldown) return false;
  if (ytdlpUpdatePromise) return ytdlpUpdatePromise;
  lastYtdlpUpdateAttempt = now;
  try {
    fs.writeFileSync(config.maintenanceStatePath, JSON.stringify({ lastYtdlpUpdateAttempt }, null, 2));
  } catch (error) {
    console.error('[RECOVERY] Could not persist yt-dlp maintenance state:', errorText(error));
  }
  console.log(`[RECOVERY] Checking yt-dlp for updates: ${reason}`);
  ytdlpUpdatePromise = ytdlp.update()
    .then(() => {
      console.log('[RECOVERY] yt-dlp update check completed.');
      return true;
    })
    .catch((error) => {
      console.error('[RECOVERY] yt-dlp update failed; continuing with the installed version:', errorText(error));
      return false;
    })
    .finally(() => { ytdlpUpdatePromise = null; });
  return ytdlpUpdatePromise;
}

async function withRecovery(operation, { label, retries, allowYtdlpUpdate = false }) {
  let updated = false;
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const permanent = isPermanentMediaError(error);
      console.error(`[RECOVERY] ${label} failed (attempt ${attempt + 1}/${retries + 1}, permanent=${permanent}):`, errorText(error));
      // Authentication/access challenges must reach the cookie-fallback layer
      // immediately; retrying the same public request first only adds traffic.
      if (permanent || isCookieError(error) || attempt >= retries) throw error;
      if (allowYtdlpUpdate && !updated && suggestsYtdlpUpdate(error)) {
        updated = await updateYtdlp(`${label} extractor failure`);
      }
      const delay = config.retryBaseDelay * (2 ** attempt);
      console.log(`[RECOVERY] Retrying ${label} in ${delay}ms.`);
      await sleep(delay);
    }
  }
}

function readToken() {
  if (process.env.DISCORD_TOKEN?.trim()) return process.env.DISCORD_TOKEN.trim();
  if (!fs.existsSync(config.tokenFilePath)) {
    throw new Error(`Discord token not found. Put it in ${config.tokenFilePath} or set DISCORD_TOKEN.`);
  }
  return fs.readFileSync(config.tokenFilePath, 'utf8').trim();
}

function themedContent(content) {
  if (typeof content !== 'string' || /^[🎶📻📜🔎🎛️⏭️👋🔀🩺⚠️🛠️🎵]/u.test(content)) return content;
  if (/retry|recover|searching|replacement|fallback|standard stream|ended early|hiccup/i.test(content)) {
    return `🛠️ ${content}`;
  }
  if (/error|couldn(?:'t| not)|cannot|can't|need|no song|not available|unavailable|expired|missing|invalid|timed out|cancelled|queue is full|already have|provide |that's not|there is no/i.test(content)) {
    return `⚠️ ${content}`;
  }
  return `🎵 ${content}`;
}

function logAndSend(channel, content) {
  const themed = themedContent(content);
  console.log(`[BOT → ${channel?.guild?.name ?? 'Unknown'}#${channel?.name ?? 'Unknown'}] ${themed}`);
  return channel.send(themed).catch((error) => console.error('Could not send Discord message:', error));
}

function logAndReply(message, content) {
  const themed = themedContent(content);
  console.log(`[BOT → ${message.guild?.name ?? 'Unknown'}#${message.channel?.name ?? 'Unknown'}] ${themed}`);
  return message.reply(themed).catch((error) => console.error('Could not reply in Discord:', error));
}

async function sendQueue(message, songs) {
  const pages = [];
  let page = '📜 **Grunko Queue**\n';
  songs.forEach((song, index) => {
    const line = `${index + 1}. ${song.title} -- (${formatDuration(song.duration)})\n`;
    if (page.length + line.length > 1900) {
      pages.push(page.trimEnd());
      page = `📜 **Grunko Queue -- continued**\n${line}`;
    } else {
      page += line;
    }
  });
  if (page.trim()) pages.push(page.trimEnd());
  await logAndReply(message, pages[0]);
  for (const continuation of pages.slice(1)) await logAndSend(message.channel, continuation);
}

function buildQueueEmbed(guildId, requestedPage = 0) {
  const songs = guildQueues.get(guildId)?.songs || [];
  const pageCount = Math.max(1, Math.ceil(songs.length / 10));
  const page = Math.min(Math.max(0, requestedPage), pageCount - 1);
  const firstIndex = page * 10;
  const pageSongs = songs.slice(firstIndex, firstIndex + 10);
  const description = pageSongs.length
    ? pageSongs.map((song, index) => `**${firstIndex + index + 1}.** ${song.title} -- \`${formatDuration(song.duration)}\``).join('\n')
    : 'No songs are waiting in the wings.';
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle('📜 Grunko Queue')
    .setDescription(description)
    .setFooter({ text: `Page ${page + 1} of ${pageCount} • ${songs.length} upcoming song${songs.length === 1 ? '' : 's'}` });

  if (pageCount === 1) return { embeds: [embed], components: [] };
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`queue:${guildId}:${page - 1}`)
      .setLabel('Previous')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page === 0),
    new ButtonBuilder()
      .setCustomId(`queue:${guildId}:${page + 1}`)
      .setLabel('Next')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(page === pageCount - 1),
  );
  return { embeds: [embed], components: [row] };
}

function ytdlpOptions(cookieSource = 'none') {
  if (cookieSource === 'firefox') return { cookiesFromBrowser: 'firefox' };
  if (cookieSource === 'file' && cookiesAreUsable()) return { cookies: config.cookiesFilePath };
  return {};
}

function youtubeChallengeOptions() {
  return {
    jsRuntimes: `node:${process.execPath}`,
    remoteComponents: 'ejs:github',
  };
}

function youtubeMusicAccessOptions(enabled = false) {
  if (!enabled) return {};
  return {
    ...youtubeChallengeOptions(),
    extractorArgs: 'youtube:player_client=web_music',
  };
}

function sanitizeUrlInput(input) {
  let value = String(input || '').trim();
  if (value.startsWith('<') && value.endsWith('>')) value = value.slice(1, -1);
  value = value.replace(/^(?:\*\*|__|~~|`)+/, '').replace(/(?:\*\*|__|~~|`)+$/, '');
  return value;
}

function normalizeMediaUrl(input) {
  const parsed = new URL(sanitizeUrlInput(input));
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Unsupported URL');

  const hostname = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const youtubeHosts = new Set(['youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com', 'youtu.be']);
  if (!youtubeHosts.has(hostname)) return parsed.toString();

  let videoId = null;
  if (hostname === 'youtu.be') {
    videoId = parsed.pathname.split('/').filter(Boolean)[0];
  } else if (parsed.pathname === '/watch') {
    videoId = parsed.searchParams.get('v');
  } else {
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (['shorts', 'live', 'embed'].includes(parts[0])) videoId = parts[1];
  }

  if (!videoId || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    throw new Error('Invalid YouTube video URL');
  }
  return `https://www.youtube.com/watch?v=${videoId}`;
}

function normalizePlaylistUrl(input) {
  const parsed = new URL(sanitizeUrlInput(input));
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Unsupported URL');
  const hostname = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const youtubeHosts = new Set(['youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']);
  if (!youtubeHosts.has(hostname)) throw new Error('Playlists must be YouTube URLs');
  const playlistId = parsed.searchParams.get('list');
  if (!playlistId || !/^[A-Za-z0-9_-]{10,}$/.test(playlistId)) {
    throw new Error('Invalid YouTube playlist URL');
  }
  const seedVideoId = parsed.searchParams.get('v');
  if (playlistId.startsWith('RD') && seedVideoId && /^[A-Za-z0-9_-]{11}$/.test(seedVideoId)) {
    return `https://www.youtube.com/watch?v=${seedVideoId}&list=${playlistId}`;
  }
  return `https://www.youtube.com/playlist?list=${playlistId}`;
}

function classifyYouTubePlaylistInput(input) {
  try {
    const sanitized = sanitizeUrlInput(input);
    const parsed = new URL(sanitized);
    const hostname = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (!['youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be'].includes(hostname)) return 'none';
    if (!parsed.searchParams.get('list')) return 'none';

    const radioAtEnd = parsed.pathname === '/watch' && /[?&]start_radio=1(?:#.*)?$/i.test(sanitized);
    if (radioAtEnd) return 'radio';
    if (parsed.pathname === '/playlist') return 'playlist';

    const videoId = parsed.searchParams.get('v');
    if (parsed.pathname === '/watch' && /^[A-Za-z0-9_-]{11}$/.test(videoId || '')) return 'ambiguous';
    return 'playlist';
  } catch {
    return 'none';
  }
}

function formatTimestamp(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '?:??';
  const minutes = Math.floor(seconds / 60);
  const remainder = Math.floor(seconds % 60);
  return `${minutes}:${String(remainder).padStart(2, '0')}`;
}

function formatDuration(seconds) {
  return Number.isFinite(seconds) && seconds > 0 ? formatTimestamp(seconds) : 'unknown length';
}

function playbackElapsedSeconds(state) {
  const resourceElapsed = Number(state?.player?.state?.resource?.playbackDuration) / 1000;
  if (Number.isFinite(resourceElapsed) && resourceElapsed >= 0) return resourceElapsed;
  if (state?.current?.startedAt) return Math.max(0, (Date.now() - state.current.startedAt) / 1000);
  return 0;
}

function playbackProgress(state) {
  const elapsed = playbackElapsedSeconds(state);
  const total = Number(state?.nowPlaying?.duration) || null;
  const displayElapsed = total ? Math.min(elapsed, total) : elapsed;
  return `${formatTimestamp(displayElapsed)}/${total ? formatTimestamp(total) : '?:??'}`;
}

function updateVoiceChannelStatus(state, force = false, alwaysWrite = false) {
  if (!state?.voiceChannelId || !client.user) return Promise.resolve();
  const suffix = state.nowPlaying ? ` -- (${playbackProgress(state)})` : '';
  const maxTitleLength = Math.max(1, 500 - '🎶 '.length - suffix.length);
  const title = state.nowPlaying?.title || '';
  const shortenedTitle = title.length > maxTitleLength
    ? `${title.slice(0, Math.max(1, maxTitleLength - 1))}…`
    : title;
  const status = state.nowPlaying ? `🎶 ${shortenedTitle}${suffix}` : null;
  const now = Date.now();
  if (!alwaysWrite && status === state.voiceStatusTarget) return state.voiceStatusPromise || Promise.resolve();
  if (status && !force && now - (state.voiceStatusLastAttempt || 0) < 30_000) {
    return state.voiceStatusPromise || Promise.resolve();
  }
  state.voiceStatusLastAttempt = now;
  state.voiceStatusTarget = status;
  // Serialize status writes so a delayed song update cannot overwrite a later clear.
  state.voiceStatusPromise = (state.voiceStatusPromise || Promise.resolve())
    .then(() => client.rest.put(Routes.channelVoiceStatus(state.voiceChannelId), { body: { status } }))
    .then(() => {
      state.voiceStatusLastText = status;
      state.voiceStatusPermissionWarned = false;
    })
    .catch((error) => {
      if (state.voiceStatusTarget === status) state.voiceStatusTarget = state.voiceStatusLastText;
      if (!state.voiceStatusPermissionWarned) {
        console.error('[STATUS] Could not update voice channel status. Ensure the bot has Set Voice Channel Status permission:', errorText(error));
        state.voiceStatusPermissionWarned = true;
      }
    });
  return state.voiceStatusPromise;
}

function formatUptime() {
  const totalMinutes = Math.max(0, Math.floor(process.uptime() / 60));
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function updateBotPresence() {
  if (!client.user) return;
  // Keep the public health indicator privacy-safe: uptime and aggregate server
  // count only. Authentication details are sent privately to the owner.
  const activeStates = [...guildQueues.values()]
    .filter((state) => state.nowPlaying)
    .sort((a, b) => (b.current?.startedAt || 0) - (a.current?.startedAt || 0));
  for (const state of activeStates) updateVoiceChannelStatus(state);
  const serviceMode = testingMode
    ? 'TESTING'
    : (cookieStatus() === 'active' ? 'full service' : 'public fallback');
  const healthText = `${serviceMode} • up ${formatUptime()}`;
  if (!activeStates.length) {
    client.user.setActivity(`${healthText} • -help`, { type: ActivityType.Listening });
    return;
  }
  const serverLabel = activeStates.length === 1 ? 'server' : 'servers';
  client.user.setActivity(`music in ${activeStates.length} ${serverLabel} • ${healthText}`, { type: ActivityType.Playing });
}

function musicSearchScore(entry, index, query) {
  const title = String(entry.title || '').toLowerCase();
  const channel = String(entry.channel || entry.uploader || '').toLowerCase();
  const terms = normalizeSearchText(query).split(' ').filter((term) => term.length > 1);
  const matchingTerms = terms.filter((term) => title.includes(term) || channel.includes(term)).length;
  let score = 100 - index * 4 + matchingTerms * 5;
  if (/\s-\stopic$/.test(channel)) score += 18;
  if (/official (?:audio|video)|lyrics?|audio|music video|soundtrack/.test(title)) score += 10;
  if (Number(entry.duration) >= 60 && Number(entry.duration) <= 15 * 60) score += 4;
  if (/shorts?|clip|trailer|reaction/.test(title)) score -= 8;
  return score;
}

async function searchYouTube(query, resultLimit = 5) {
  const fileCookiesAvailable = cookiesAreUsable();
  const lookup = (cookieSource) => withRecovery(() => ytdlp(`ytsearch12:${query}`, {
    dumpSingleJson: true,
    flatPlaylist: true,
    playlistEnd: 12,
    noWarnings: true,
    socketTimeout: 15,
    ...youtubeChallengeOptions(),
    ...ytdlpOptions(cookieSource),
  }), { label: 'YouTube search', retries: config.metadataRetries, allowYtdlpUpdate: true });
  let info;
  try {
    info = await lookup('none');
  } catch (error) {
    if (!isCookieError(error)) throw error;
    console.log('[RECOVERY] YouTube search needs authenticated access; trying the signed-in Firefox profile.');
    try {
      info = await lookup('firefox');
    } catch (firefoxError) {
      if (!fileCookiesAvailable) throw firefoxError;
      console.warn('[RECOVERY] Firefox cookie access failed during search; trying cookies.txt.');
      info = await lookup('file');
    }
  }

  return (info.entries || [])
    .filter((entry) => entry?.id && /^[A-Za-z0-9_-]{11}$/.test(entry.id))
    .map((entry, index) => ({
      url: `https://www.youtube.com/watch?v=${entry.id}`,
      title: entry.title || 'Unknown title',
      sourceChannel: entry.channel || entry.uploader || 'Unknown channel',
      duration: Number(entry.duration) || null,
      score: musicSearchScore(entry, index, query),
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, Math.min(12, resultLimit)));
}

function extractSpotifyUrls(input) {
  const matches = String(input || '').match(/https?:\/\/open\.spotify\.com\/[^\s<>]+/gi) || [];
  const found = [];
  for (const match of matches) {
    try {
      const parsed = new URL(match.replace(/[),.;]+$/, ''));
      const parts = parsed.pathname.split('/').filter(Boolean);
      const typeIndex = parts.findIndex((part) => ['track', 'playlist'].includes(part.toLowerCase()));
      const type = typeIndex >= 0 ? parts[typeIndex].toLowerCase() : null;
      const id = typeIndex >= 0 ? parts[typeIndex + 1] : null;
      if (!type || !id || !/^[A-Za-z0-9]+$/.test(id)) continue;
      const url = `https://open.spotify.com/${type}/${id}`;
      if (!found.some((item) => item.url === url)) found.push({ type, url });
    } catch {
      // Ignore malformed URLs and let the command return a useful message.
    }
  }
  return found;
}

function spotifyTrackToQueueSong(track, playlistTitle = null) {
  const name = String(track.name || track.track || track.title || '').trim();
  const artist = String(track.artist || '').trim();
  if (!name) return null;
  return {
    title: artist ? `${artist} - ${name}` : name,
    spotifyQuery: [artist, name].filter(Boolean).join(' '),
    spotifyTrackName: name,
    spotifyArtist: artist,
    spotifyDuration: Number(track.duration || track.duration_ms) / 1000 || null,
    sourcePlaylist: playlistTitle,
    sourceChannel: artist || null,
    playbackAttempts: 0,
  };
}

function significantWords(value) {
  const ignored = new Set(['a', 'an', 'and', 'the', 'feat', 'featuring', 'ft', 'official', 'audio', 'video', 'lyrics', 'lyric']);
  return normalizeSearchText(value).split(' ').filter((word) => word.length > 1 && !ignored.has(word));
}

function wordCoverage(expected, actual) {
  const words = significantWords(expected);
  if (!words.length) return 0;
  const actualWords = new Set(significantWords(actual));
  return words.filter((word) => actualWords.has(word)).length / words.length;
}

function externalMatchDetails(song, candidate) {
  const title = normalizeSearchText(song.spotifyTrackName || song.appleMusicTrackName);
  const artist = normalizeSearchText(song.spotifyArtist || song.appleMusicArtist);
  const expectedDuration = song.spotifyDuration || song.appleMusicDuration;
  const candidateTitle = normalizeSearchText(candidate.title);
  const candidateChannel = normalizeSearchText(candidate.sourceChannel);
  const titleCoverage = wordCoverage(title, candidateTitle);
  const artistCoverage = artist ? wordCoverage(artist, `${candidateTitle} ${candidateChannel}`) : 1;
  const titleExact = Boolean(title && candidateTitle.includes(title));
  const durationDifference = expectedDuration && candidate.duration
    ? Math.abs(expectedDuration - candidate.duration)
    : null;
  const durationTolerance = expectedDuration ? Math.max(25, expectedDuration * 0.20) : null;
  const durationAcceptable = durationDifference === null || durationDifference <= durationTolerance;
  const titleAcceptable = titleExact || titleCoverage >= 0.75;
  const artistAcceptable = !artist || artistCoverage >= 0.5 || (titleExact && title.split(' ').length >= 2);
  const requestedVariant = /live|remix|cover|sped up|slowed/.test(title);
  const unwantedVariant = !requestedVariant && /live|remix|cover|sped up|slowed/.test(candidateTitle);
  let score = candidate.score || 0;
  score += titleCoverage * 70;
  score += artistCoverage * 45;
  if (titleExact) score += 35;
  if (/topic|official audio/.test(`${candidateChannel} ${candidateTitle}`)) score += 15;
  if (durationDifference !== null) score += Math.max(0, 25 - durationDifference / 2);
  if (unwantedVariant) score -= 25;
  return {
    accepted: titleAcceptable && artistAcceptable && durationAcceptable && !unwantedVariant,
    score,
    titleCoverage,
    artistCoverage,
    durationDifference,
    reason: !titleAcceptable ? 'title mismatch'
      : !artistAcceptable ? 'artist mismatch'
        : !durationAcceptable ? 'duration mismatch'
          : unwantedVariant ? 'unrequested version'
            : 'accepted',
  };
}

async function resolveExternalSong(song) {
  const artist = song.spotifyArtist || song.appleMusicArtist;
  const title = song.spotifyTrackName || song.appleMusicTrackName;
  // One contextual search is enough for a first pass. The previous three
  // searches multiplied YouTube traffic before the bot even tried playback.
  const candidates = (await searchYouTube(`${artist} ${title} official audio`, 8))
    .map((candidate) => ({ candidate, match: externalMatchDetails(song, candidate) }))
    .sort((a, b) => b.match.score - a.match.score);
  const sourceName = song.spotifyQuery ? 'SPOTIFY' : 'APPLE MUSIC';
  const rejected = candidates.filter(({ match }) => !match.accepted);
  if (rejected.length) {
    console.log(`[${sourceName}] Rejected ${rejected.length} candidate(s) for ${song.title}: ` +
      rejected.slice(0, 5).map(({ candidate, match }) => `${candidate.title} (${match.reason})`).join('; '));
  }
  let lastError;
  const accepted = candidates.filter(({ match }) => match.accepted);
  const attempts = accepted.length ? accepted.slice(0, 3) : [];
  for (const { candidate } of attempts) {
    try {
      const resolved = await resolveSong(candidate.url);
      return {
        ...song,
        ...resolved,
        sourcePlaylist: song.sourcePlaylist,
        sourceChannel: artist || resolved.sourceChannel,
        metadataValidated: true,
      };
    } catch (error) {
      lastError = error;
      // A challenge is a source-wide condition, not a reason to hammer every
      // search result. Cookies are still tried by resolveSong when required.
      if (isCookieError(error)) break;
    }
  }
  const failure = lastError || new Error(`No confident YouTube match found for ${song.title}`);
  failure.matchChoices = candidates.slice(0, 5).map(({ candidate, match }) => ({
    url: candidate.url,
    title: candidate.title,
    sourceChannel: candidate.sourceChannel,
    duration: candidate.duration,
    score: match.score,
    accepted: match.accepted,
  }));
  throw failure;
}

function extractAppleMusicUrls(input) {
  const matches = String(input || '').match(/https?:\/\/(?:music\.)?apple\.com\/[^\s<>]+/gi) || [];
  const found = [];
  for (const match of matches) {
    try {
      const parsed = new URL(match.replace(/[),.;]+$/, ''));
      if (parsed.hostname.toLowerCase() !== 'music.apple.com') continue;
      const path = parsed.pathname.toLowerCase();
      let type = null;
      if (path.includes('/playlist/')) type = 'playlist';
      else if (path.includes('/song/') || (path.includes('/album/') && parsed.searchParams.get('i'))) type = 'track';
      if (!type) continue;
      parsed.hash = '';
      const url = parsed.toString();
      if (!found.some((item) => item.url === url)) found.push({ type, url });
    } catch {
      // Ignore malformed URLs and let the command return a useful message.
    }
  }
  return found;
}

function isoDurationToSeconds(value) {
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/i.exec(String(value || ''));
  if (!match) return null;
  return Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0);
}

function scriptJson(html, marker) {
  const markerIndex = html.indexOf(marker);
  if (markerIndex < 0) throw new Error(`Apple Music page is missing ${marker}`);
  const start = html.indexOf('>', markerIndex) + 1;
  const end = html.indexOf('</script>', start);
  if (!start || end < 0) throw new Error(`Apple Music page has invalid ${marker}`);
  return JSON.parse(html.slice(start, end));
}

async function fetchAppleMusicPage(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'music.apple.com') {
    throw new Error('Unsupported Apple Music URL');
  }
  const response = await fetch(parsed, {
    headers: { 'user-agent': 'Mozilla/5.0 GrunkoMusicBot/2.0' },
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`Apple Music returned HTTP ${response.status}`);
  const html = await response.text();
  if (html.length > 10_000_000) throw new Error('Apple Music response was unexpectedly large');
  return html;
}

function appleMusicTrackToQueueSong(track, playlistTitle = null) {
  const name = String(track.name || track.title || '').trim();
  const artist = String(track.artist || track.artistName || '').trim();
  if (!name) return null;
  return {
    title: artist ? `${artist} - ${name}` : name,
    appleMusicQuery: [artist, name].filter(Boolean).join(' '),
    appleMusicTrackName: name,
    appleMusicArtist: artist,
    appleMusicDuration: Number(track.duration) || null,
    sourcePlaylist: playlistTitle,
    sourceChannel: artist || null,
    playbackAttempts: 0,
  };
}

async function readAppleMusic(url, type) {
  const html = await fetchAppleMusicPage(url);
  if (type === 'track') {
    const structured = scriptJson(html, 'application/ld+json');
    const recording = structured.audio?.['@type'] === 'MusicRecording' ? structured.audio : structured;
    const artists = recording.byArtist || recording.inAlbum?.byArtist || [];
    return {
      type,
      title: recording.name || structured.name,
      artist: artists.map((artist) => artist.name).filter(Boolean).join(', '),
      duration: isoDurationToSeconds(recording.duration || structured.timeRequired),
    };
  }

  const serverData = scriptJson(html, 'serialized-server-data');
  const tracks = [];
  const seen = new Set();
  let playlistTitle = null;
  const visit = (value) => {
    if (!value || typeof value !== 'object') return;
    if (!playlistTitle && value.contentDescriptor?.kind === 'playlist' && value.title) {
      playlistTitle = String(value.title).trim();
    }
    if (value.contentDescriptor?.kind === 'song' && value.title && value.artistName) {
      const id = value.contentDescriptor.identifiers?.storeAdamID || value.contentDescriptor.url || `${value.artistName}:${value.title}`;
      if (!seen.has(id)) {
        seen.add(id);
        tracks.push({ title: value.title, artist: value.artistName, duration: Number(value.duration) / 1000 || null });
      }
    }
    for (const child of Object.values(value)) visit(child);
  };
  visit(serverData);
  if (!playlistTitle) {
    try {
      playlistTitle = scriptJson(html, 'application/ld+json').name;
    } catch {
      // Some valid Apple Music playlist pages omit JSON-LD.
    }
  }
  return { type, title: playlistTitle || 'Apple Music playlist', tracks };
}

async function resolvePlaylist(url, maxEntries) {
  const normalizedUrl = normalizePlaylistUrl(url);
  const fileCookiesAvailable = cookiesAreUsable();
  const lookup = (cookieSource) => withRecovery(() => ytdlp(normalizedUrl, {
      dumpSingleJson: true,
      flatPlaylist: true,
      playlistEnd: maxEntries,
      noWarnings: true,
      socketTimeout: 15,
      ...youtubeChallengeOptions(),
      ...ytdlpOptions(cookieSource),
    }), { label: 'YouTube playlist lookup', retries: config.metadataRetries, allowYtdlpUpdate: true });

  let info;
  let cookieSource = 'none';
  const cookieSourcesTried = [];
  try {
    info = await lookup('none');
  } catch (error) {
    if (!isCookieError(error)) throw error;
    console.log('[RECOVERY] Playlist needs authenticated access; trying the signed-in Firefox profile.');
    cookieSourcesTried.push('firefox');
    try {
      info = await lookup('firefox');
      cookieSource = 'firefox';
    } catch (firefoxError) {
      if (!fileCookiesAvailable) throw firefoxError;
      console.warn('[RECOVERY] Firefox cookie access failed; trying the owner-provided cookies.txt fallback.');
      cookieSourcesTried.push('file');
      try {
        info = await lookup('file');
        cookieSource = 'file';
      } catch (fileError) {
        if (isCookieRejectionError(fileError)) markCookiesUnhealthy(fileError);
        throw fileError;
      }
    }
  }

  const songs = (info.entries || [])
    .filter((entry) => entry?.id && /^[A-Za-z0-9_-]{11}$/.test(entry.id))
    .filter((entry) => !/\[(private|deleted) video\]/i.test(entry.title || ''))
    .slice(0, maxEntries)
    .map((entry) => ({
      url: `https://www.youtube.com/watch?v=${entry.id}`,
      title: entry.title || 'Unknown title',
      duration: Number(entry.duration) || null,
      playbackAttempts: 0,
      requiresCookies: cookieSource !== 'none',
      cookieSource,
      cookieSourcesTried,
      sourcePlaylist: info.title || null,
      sourceChannel: entry.channel || entry.uploader || null,
      youtubeMusicFallback: /\s*-\s*Topic\s*$/i.test(entry.channel || entry.uploader || ''),
      youtubeMusicFallbackAttempted: /\s*-\s*Topic\s*$/i.test(entry.channel || entry.uploader || ''),
    }));

  return { title: info.title || 'YouTube playlist', songs };
}

async function resolveSong(url) {
  const normalizedUrl = normalizeMediaUrl(url);
  const fileCookiesAvailable = cookiesAreUsable();
  const lookup = (cookieSource, useYouTubeMusic = false) => withRecovery(() => ytdlp(normalizedUrl, {
      dumpSingleJson: true,
      noPlaylist: true,
      noWarnings: true,
      socketTimeout: 15,
      ...(useYouTubeMusic ? { format: 'bestaudio/best' } : {}),
      ...youtubeChallengeOptions(),
      ...youtubeMusicAccessOptions(useYouTubeMusic),
      ...ytdlpOptions(cookieSource),
    }), { label: 'YouTube metadata lookup', retries: config.metadataRetries, allowYtdlpUpdate: true });
  let info;
  let cookieSource = 'none';
  const cookieSourcesTried = [];
  let youtubeMusicFallback = false;
  let triedYouTubeMusic = false;
  try {
    info = await lookup('none');
  } catch (error) {
    if (isPermanentMediaError(error)) {
      triedYouTubeMusic = true;
      try {
        console.log('[RECOVERY] Standard YouTube access unavailable; trying the YouTube Music client.');
        info = await lookup('none', true);
        youtubeMusicFallback = true;
      } catch (musicError) {
        error = musicError;
      }
    }
    if (!info) {
      if (!isCookieError(error)) throw error;
      console.log('[RECOVERY] Video needs authenticated access; trying the signed-in Firefox profile.');
      cookieSourcesTried.push('firefox');
      try {
        info = await lookup('firefox', triedYouTubeMusic);
        cookieSource = 'firefox';
      } catch (firefoxError) {
        if (!fileCookiesAvailable) throw firefoxError;
        console.warn('[RECOVERY] Firefox cookie access failed; trying the owner-provided cookies.txt fallback.');
        cookieSourcesTried.push('file');
        try {
          info = await lookup('file', triedYouTubeMusic);
          cookieSource = 'file';
        } catch (fileError) {
          if (isCookieRejectionError(fileError)) markCookiesUnhealthy(fileError);
          throw fileError;
        }
      }
      if (cookieSource !== 'none') {
        youtubeMusicFallback = triedYouTubeMusic;
      }
    }
  }
  return {
    url: normalizedUrl,
    title: info.title || 'Unknown title',
    duration: Number(info.duration) || null,
    sourceChannel: info.channel || info.uploader || null,
    requiresCookies: cookieSource !== 'none',
    cookieSource,
    cookieSourcesTried,
    youtubeMusicFallback,
    youtubeMusicFallbackAttempted: youtubeMusicFallback,
  };
}

function songNeedsResolution(song) {
  return Boolean((song.spotifyQuery || song.appleMusicQuery) && !song.metadataValidated) ||
    Boolean(song.sourcePlaylist && !song.metadataValidated && !song.discordAttachment);
}

async function resolveQueuedSong(song) {
  if (song.spotifyQuery || song.appleMusicQuery) return resolveExternalSong(song);
  if (song.sourcePlaylist && !song.metadataValidated && !song.discordAttachment) {
    const resolved = await resolveSong(song.url);
    return {
      ...song,
      ...resolved,
      sourcePlaylist: song.sourcePlaylist,
      sourceChannel: resolved.sourceChannel || song.sourceChannel,
      metadataValidated: true,
    };
  }
  return song;
}

function scheduleSongResolution(state, song) {
  if (!songNeedsResolution(song)) return Promise.resolve(song);
  if (song.resolutionPromise) return song.resolutionPromise;
  song.resolutionState = 'queued';
  const task = resolutionTail.then(async () => {
    if (guildQueues.get(state.guildId) !== state ||
        (state.nowPlaying !== song && !state.songs.includes(song))) {
      if (guildQueues.get(state.guildId) === state) prefetchQueuedSongs(state);
      return song;
    }
    const delay = Math.max(0, nextPrefetchAt - Date.now());
    if (delay) await sleep(delay);
    song.resolutionState = 'resolving';
    try {
      Object.assign(song, await resolveQueuedSong(song));
      song.resolutionState = 'ready';
      return song;
    } catch (error) {
      song.resolutionError = error;
      song.resolutionCandidates = error.matchChoices || [];
      song.resolutionState = 'failed';
      throw error;
    } finally {
      nextPrefetchAt = Date.now() + config.playlistPrefetchInterval;
      prefetchQueuedSongs(state);
    }
  });
  song.resolutionPromise = task;
  // Keep the global serial chain usable after one bad/private/deleted item.
  resolutionTail = task.catch(() => {});
  return task;
}

function prefetchQueuedSongs(state) {
  // Keep one lookahead task per server. Selecting the next item after each
  // completion means a newly inserted song can jump ahead of a long playlist.
  const nextSong = state.songs.find((song) => songNeedsResolution(song) && !song.resolutionPromise);
  if (nextSong) scheduleSongResolution(state, nextSong).catch(() => {});
}

function normalizeSearchText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\s*-\s*topic\s*$/i, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function isContextualReplacement(song, candidate) {
  const targetTitle = normalizeSearchText(song.title);
  const candidateTitle = normalizeSearchText(candidate.title);
  if (!targetTitle || !candidateTitle.includes(targetTitle)) return false;

  const sourceArtist = normalizeSearchText(song.sourceChannel);
  if (!sourceArtist) return true;
  const candidateArtist = normalizeSearchText(candidate.sourceChannel);
  return candidateArtist.includes(sourceArtist) || candidateTitle.includes(sourceArtist);
}

async function findPlayableReplacement(song) {
  const originalId = new URL(song.url).searchParams.get('v');
  const sourceArtist = String(song.sourceChannel || '').replace(/\s*-\s*Topic\s*$/i, '').trim();
  const context = [song.title, sourceArtist, song.sourcePlaylist].filter(Boolean).join(' ');
  let search;
  try {
    search = await searchYouTube(context, 10);
  } catch (error) {
    console.error('[RECOVERY] Replacement search failed:', errorText(error));
    return null;
  }

  for (const entry of search.slice(0, 10)) {
    const candidateId = new URL(entry.url).searchParams.get('v');
    if (!candidateId || candidateId === originalId) continue;
    const searchCandidate = {
      title: entry.title || '',
      sourceChannel: entry.sourceChannel || null,
    };
    if (!isContextualReplacement(song, searchCandidate)) continue;
    try {
      const replacement = await resolveSong(entry.url);
      if (replacement.duration && replacement.duration > 20 * 60) continue;
      if (!isContextualReplacement(song, replacement)) continue;
      return { ...replacement, playbackAttempts: 0, replacementAttempted: true };
    } catch (error) {
      console.error(`[RECOVERY] Replacement candidate ${candidateId} was not playable:`, errorText(error));
    }
  }
  return null;
}

function createAudioPipeline(url, cookieSource = 'none', youtubeMusicFallback = false) {
  let intentionalShutdown = false;
  let downloadErrors = '';
  let ffmpegErrors = '';
  const output = new PassThrough();
  const usedCookieSource = cookieSource === 'firefox'
    ? 'firefox'
    : cookieSource === 'file' && cookiesAreUsable() ? 'file' : 'none';
  const download = ytdlp.exec(url, {
    format: 'bestaudio/best',
    output: '-',
    noPlaylist: true,
    noWarnings: true,
    quiet: true,
    retries: config.downloadRetries,
    fragmentRetries: config.downloadRetries,
    fileAccessRetries: config.downloadRetries,
    retrySleep: 'http:linear=1::5',
    socketTimeout: 15,
    ...youtubeChallengeOptions(),
    ...youtubeMusicAccessOptions(youtubeMusicFallback),
    ...ytdlpOptions(usedCookieSource),
  }, { stdio: ['ignore', 'pipe', 'pipe'] });
  download.catch((error) => {
    if (intentionalShutdown) {
      console.log('[RECOVERY] Expected yt-dlp termination during playback cleanup.');
      return;
    }
    output.destroy(new Error(`yt-dlp process failed: ${errorText(error).slice(0, 2000)}`));
  });

  const ffmpeg = spawn(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0',
    '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1',
  ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });

  download.stdout.pipe(ffmpeg.stdin);
  ffmpeg.stdout.pipe(output);
  const handlePipeError = (label) => (error) => {
    if (intentionalShutdown || isExpectedPipeError(error)) {
      console.log(`[RECOVERY] Expected ${label} pipe closure.`);
      return;
    }
    output.destroy(new Error(`${label} pipe failed: ${errorText(error).slice(0, 2000)}`));
  };
  download.stdout.on('error', handlePipeError('yt-dlp stdout'));
  ffmpeg.stdin.on('error', handlePipeError('FFmpeg stdin'));
  ffmpeg.stdout.on('error', handlePipeError('FFmpeg stdout'));
  download.stderr.on('data', (data) => {
    downloadErrors = `${downloadErrors}${data}`.slice(-8000);
    console.error(`yt-dlp: ${data.toString().trim()}`);
  });
  ffmpeg.stderr.on('data', (data) => {
    ffmpegErrors = `${ffmpegErrors}${data}`.slice(-8000);
    console.error(`ffmpeg: ${data.toString().trim()}`);
  });
  download.on('error', (error) => { if (!intentionalShutdown) output.destroy(error); });
  ffmpeg.on('error', (error) => { if (!intentionalShutdown) output.destroy(error); });
  download.on('close', (code) => {
    if (!intentionalShutdown && code !== 0) {
      output.destroy(new Error(`yt-dlp exited with code ${code}: ${downloadErrors}`));
    }
  });
  ffmpeg.on('close', (code) => {
    if (!intentionalShutdown && code !== 0) {
      output.destroy(new Error(`FFmpeg exited with code ${code}: ${ffmpegErrors}`));
    }
  });

  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    intentionalShutdown = true;
    download.stdout?.unpipe(ffmpeg.stdin);
    ffmpeg.stdout?.unpipe(output);
    output.destroy();
    download.kill();
    ffmpeg.kill();
  };

  return { stream: output, cleanup, usedCookieSource };
}

function createAttachmentAudioPipeline(url) {
  let intentionalShutdown = false;
  let ffmpegErrors = '';
  const output = new PassThrough();
  const ffmpeg = spawn(ffmpegPath, [
    '-nostdin', '-hide_banner', '-loglevel', 'error',
    '-rw_timeout', '15000000',
    '-protocol_whitelist', 'file,http,https,tcp,tls,crypto',
    '-i', url, '-vn',
    '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1',
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

  ffmpeg.stdout.pipe(output);
  ffmpeg.stdout.on('error', (error) => {
    if (!intentionalShutdown && !isExpectedPipeError(error)) output.destroy(error);
  });
  ffmpeg.stderr.on('data', (data) => {
    ffmpegErrors = `${ffmpegErrors}${data}`.slice(-8000);
    console.error(`ffmpeg attachment: ${data.toString().trim()}`);
  });
  ffmpeg.on('error', (error) => { if (!intentionalShutdown) output.destroy(error); });
  ffmpeg.on('close', (code) => {
    if (!intentionalShutdown && code !== 0) {
      output.destroy(new Error(`FFmpeg attachment playback exited with code ${code}: ${ffmpegErrors}`));
    }
  });

  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    intentionalShutdown = true;
    ffmpeg.stdout?.unpipe(output);
    output.destroy();
    ffmpeg.kill();
  };

  return { stream: output, cleanup, usedCookies: false };
}

function probeAttachmentDuration(url) {
  return new Promise((resolve) => {
    let stderr = '';
    let settled = false;
    const ffmpeg = spawn(ffmpegPath, [
      '-nostdin', '-hide_banner', '-loglevel', 'info',
      '-rw_timeout', '10000000',
      '-protocol_whitelist', 'file,http,https,tcp,tls,crypto',
      '-i', url, '-map', '0:a:0?', '-t', '0.01', '-f', 'null', '-',
    ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      const match = /Duration:\s*(\d{1,2}):(\d{2}):(\d{2}(?:\.\d+)?)/i.exec(stderr);
      if (!match) return resolve(null);
      const duration = (Number(match[1]) * 3600) + (Number(match[2]) * 60) + Number(match[3]);
      resolve(Number.isFinite(duration) && duration > 0 ? duration : null);
    };
    const timeout = setTimeout(() => {
      ffmpeg.kill();
      finish();
    }, 12_000);
    timeout.unref();
    ffmpeg.stderr.on('data', (data) => {
      stderr = `${stderr}${data}`.slice(-16_000);
    });
    ffmpeg.on('error', finish);
    ffmpeg.on('close', finish);
  });
}

function clearIdleTimer(state) {
  if (state.idleTimer) clearTimeout(state.idleTimer);
  state.idleTimer = null;
}

async function destroyQueue(guildId) {
  const state = guildQueues.get(guildId);
  if (!state) return;
  state.shuttingDown = true;
  if (state.current) state.current.intentionalStop = true;
  clearIdleTimer(state);
  state.songs.length = 0;
  state.nowPlaying = null;
  guildQueues.delete(guildId);
  // Clear the channel display while the voice connection still exists. Always
  // write here so a stale remote status cannot survive a local state mismatch.
  const statusClear = updateVoiceChannelStatus(state, true, true);
  state.current?.cleanup();
  state.player.stop(true);
  await statusClear;
  state.connection.destroy();
  updateBotPresence();
}

async function announceAutomaticDisconnect(guildId, message, logLabel) {
  const state = guildQueues.get(guildId);
  if (!state || state.disconnectPending) return;
  state.disconnectPending = true;
  console.log(`[VOICE] ${logLabel}`);
  await logAndSend(state.textChannel, message);
  if (guildQueues.get(guildId) === state) await destroyQueue(guildId);
}

function scheduleDisconnect(guildId) {
  const state = guildQueues.get(guildId);
  if (!state || state.idleTimer) return;
  state.idleTimer = setTimeout(() => {
    announceAutomaticDisconnect(
      guildId,
      '👋 **Grunko has left the stage:** playback was idle for 10 minutes.',
      `Playback stayed idle for ${config.inactivityTimeout}ms; leaving.`,
    ).catch((error) => console.error('[VOICE] Could not complete the idle disconnect:', errorText(error)));
  }, config.inactivityTimeout);
}

async function playNext(guildId) {
  const state = guildQueues.get(guildId);
  if (!state || state.playing) return;
  let song = state.songs.shift();
  if (!song) return scheduleDisconnect(guildId);

  clearIdleTimer(state);
  state.playing = true;
  state.nowPlaying = song;

  try {
    if ((song.spotifyQuery || song.appleMusicQuery) && !song.metadataValidated) {
      try {
        const externalTitle = song.title;
        const sourceName = song.spotifyQuery ? 'SPOTIFY' : 'APPLE MUSIC';
        await scheduleSongResolution(state, song);
        state.nowPlaying = song;
        console.log(`[${sourceName}] Prepared ${externalTitle} as ${song.title}.`);
      } catch (error) {
        const sourceName = song.spotifyQuery ? 'Spotify' : 'Apple Music';
        console.error(`[${sourceName.toUpperCase()}] Could not resolve ${song.title}:`, errorText(error));
        const selected = await askForExternalMatch(state, song);
        if (!selected) {
          await logAndSend(state.textChannel, `I couldn't find a playable match for ${sourceName} track **${song.title}**, so I'm skipping it.`);
          state.playing = false;
          state.nowPlaying = null;
          setImmediate(() => playNext(guildId));
          return;
        }
      }
    }
    if (song.sourcePlaylist && !song.metadataValidated) {
      try {
        await scheduleSongResolution(state, song);
        state.nowPlaying = song;
      } catch (error) {
        console.error(`[RECOVERY] Playlist entry validation failed for ${song.title}:`, errorText(error));
        if (!song.replacementAttempted) {
          song.replacementAttempted = true;
          const replacement = await findPlayableReplacement(song);
          if (replacement) {
            state.songs.unshift({ ...replacement, metadataValidated: true });
            await logAndSend(state.textChannel, `The original **${song.title}** is unavailable. Found a playable replacement: **${replacement.title}**.`);
          } else {
            await logAndSend(state.textChannel, `The playlist entry **${song.title}** is unavailable, so I'm skipping it.`);
          }
        }
        state.playing = false;
        state.nowPlaying = null;
        setImmediate(() => playNext(guildId));
        return;
      }
    }
    const pipeline = song.discordAttachment
      ? createAttachmentAudioPipeline(song.url)
      : createAudioPipeline(song.url, song.cookieSource || (song.requiresCookies ? 'file' : 'none'), song.youtubeMusicFallback);
    const generation = Symbol('playback');
    state.current = { ...pipeline, generation, startedAt: Date.now(), intentionalStop: false };
    state.player.play(createAudioResource(pipeline.stream, {
      inputType: StreamType.Raw,
      metadata: { generation },
    }));
    updateVoiceChannelStatus(state, true);
    updateBotPresence();
    await logAndSend(state.textChannel, `🎶 **Grunko is playing:** ${song.title} -- \`${playbackProgress(state)}\``);
  } catch (error) {
    console.error('Could not start playback:', error);
    await logAndSend(state.textChannel, `There was an error trying to play **${song.title}**.`);
    finishCurrent(guildId);
  }
}

function finishCurrent(guildId, generation = null) {
  const state = guildQueues.get(guildId);
  if (!state) return;
  if (generation && state.current?.generation !== generation) return;
  state.current?.cleanup();
  state.current = null;
  state.playing = false;
  state.nowPlaying = null;
  if (state.leaveAfterCurrent) {
    console.log(`[MODE] Finished the active song in guild ${guildId}; leaving for testing mode.`);
    setImmediate(() => destroyQueue(guildId).catch((error) => {
      console.error('[MODE] Could not leave after the active song:', errorText(error));
    }));
    return;
  }
  updateVoiceChannelStatus(state, true);
  updateBotPresence();
  setImmediate(() => playNext(guildId));
}

async function initializeQueue(message) {
  const guildId = message.guild.id;
  let state = guildQueues.get(guildId);
  if (state) return state;

  const voiceChannel = message.member.voice.channel;
  let connection;
  for (let attempt = 0; attempt <= config.voiceConnectionRetries; attempt++) {
    connection = joinVoiceChannel({
      channelId: voiceChannel.id,
      guildId,
      adapterCreator: message.guild.voiceAdapterCreator,
      selfDeaf: true,
    });
    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 30_000);
      break;
    } catch (error) {
      connection.destroy();
      console.error(`[RECOVERY] Voice connection failed (attempt ${attempt + 1}/${config.voiceConnectionRetries + 1}):`, errorText(error));
      if (attempt >= config.voiceConnectionRetries) {
        throw new Error('Discord voice connection did not become ready.', { cause: error });
      }
      await sleep(config.retryBaseDelay * (attempt + 1));
    }
  }

  const player = createAudioPlayer({
    behaviors: { noSubscriber: NoSubscriberBehavior.Pause },
  });
  state = {
    guildId,
    connection, player, songs: [], playing: false, nowPlaying: null,
    current: null, textChannel: message.channel, idleTimer: null, leaveAfterCurrent: false,
    voiceChannelId: voiceChannel.id, voiceStatusLastText: null, voiceStatusTarget: null,
    voiceStatusLastAttempt: 0, voiceStatusPromise: Promise.resolve(),
  };
  player.on('stateChange', (oldState, newState) => {
    if (newState.status === AudioPlayerStatus.Playing) clearIdleTimer(state);
    if (newState.status === AudioPlayerStatus.Paused || newState.status === AudioPlayerStatus.AutoPaused) {
      scheduleDisconnect(guildId);
    }
    if (newState.status === AudioPlayerStatus.Idle && oldState.resource) {
      const generation = oldState.resource.metadata?.generation;
      if (state.recoveringGeneration === generation) return;
      const current = state.current;
      const song = state.nowPlaying;
      const elapsedSeconds = current?.startedAt ? (Date.now() - current.startedAt) / 1000 : null;
      const endedEarly = !state.shuttingDown && !current?.intentionalStop && song?.duration && elapsedSeconds !== null &&
        elapsedSeconds < song.duration - Math.max(15, song.duration * 0.05);
      if (endedEarly && (song.playbackAttempts || 0) < config.playbackRetries) {
        song.playbackAttempts = (song.playbackAttempts || 0) + 1;
        state.songs.unshift(song);
        console.error(`[RECOVERY] Stream for ${song.title} ended after ${elapsedSeconds.toFixed(1)}s of ${song.duration}s; retrying (${song.playbackAttempts}/${config.playbackRetries}).`);
        logAndSend(state.textChannel, `Playback ended early--retrying **${song.title}**.`);
      } else if (elapsedSeconds !== null) {
        console.log(`[PLAYBACK] ${song?.title || 'Unknown title'} ended after ${elapsedSeconds.toFixed(1)}s${song?.duration ? ` (expected ${song.duration}s)` : ''}.`);
      }
      finishCurrent(guildId, generation);
    }
  });
  player.on('error', async (error) => {
    console.error('Playback error:', errorText(error).slice(0, 4000));
    const generation = error.resource?.metadata?.generation;
    if (generation && state.current?.generation !== generation) return;
    const song = state.nowPlaying;
    if (!song) return finishCurrent(guildId, generation);
    state.recoveringGeneration = generation;
    const finishRecovery = () => {
      if (state.recoveringGeneration === generation) state.recoveringGeneration = null;
      finishCurrent(guildId, generation);
    };
    const cookieSourcesTried = new Set(song.cookieSourcesTried || []);
    const usedCookieSource = state.current?.usedCookieSource || 'none';
    let nextCookieSource = null;
    if (isCookieError(error) && usedCookieSource === 'none' && !cookieSourcesTried.has('firefox')) {
      nextCookieSource = 'firefox';
    } else if (isCookieError(error) && usedCookieSource === 'firefox' && cookiesAreUsable() && !cookieSourcesTried.has('file')) {
      nextCookieSource = 'file';
    }
    if (nextCookieSource) {
      song.cookieSourcesTried = [...cookieSourcesTried, nextCookieSource];
      song.cookieSource = nextCookieSource;
      song.requiresCookies = true;
      state.songs.unshift(song);
      console.log(`[RECOVERY] ${song.title} needs authenticated playback; retrying with ${nextCookieSource === 'firefox' ? 'Firefox' : 'cookies.txt'}.`);
      finishRecovery();
      return;
    }
    if (usedCookieSource === 'file' && isCookieRejectionError(error)) {
      markCookiesUnhealthy(error);
      await notifyOwnerAboutCookieFailure();
    }
    if (isPermanentMediaError(error) && !song.youtubeMusicFallbackAttempted) {
      song.youtubeMusicFallbackAttempted = true;
      song.youtubeMusicFallback = true;
      state.songs.unshift(song);
      await logAndSend(state.textChannel, `The standard stream for **${song.title}** is unavailable--trying YouTube Music access.`);
      finishRecovery();
      return;
    }
    if (isPermanentMediaError(error) && song.sourcePlaylist && !song.replacementAttempted) {
      song.replacementAttempted = true;
      const channelContext = song.sourceChannel ? ` from **${song.sourceChannel}**` : '';
      await logAndSend(state.textChannel, `The original upload for **${song.title}**${channelContext} is unavailable--searching for the same artist and song.`);
      const replacement = await findPlayableReplacement(song);
      if (guildQueues.get(guildId) !== state || state.current?.generation !== generation) return;
      if (replacement) {
        state.songs.unshift(replacement);
        await logAndSend(state.textChannel, `Found a playable replacement: **${replacement.title}**.`);
      } else {
        await logAndSend(state.textChannel, `I couldn't find a playable replacement for **${song.title}**, so I'm skipping it.`);
      }
      finishRecovery();
      return;
    }
    song.playbackAttempts = (song.playbackAttempts || 0) + 1;
    if (!isPermanentMediaError(error) && song.playbackAttempts <= config.playbackRetries) {
      console.log(`[RECOVERY] Re-queueing ${song.title} after playback failure (${song.playbackAttempts}/${config.playbackRetries}).`);
      state.songs.unshift(song);
      logAndSend(state.textChannel, `Playback hiccup--retrying **${song.title}**.`);
      if (suggestsYtdlpUpdate(error)) updateYtdlp('playback extractor failure');
    } else {
      logAndSend(state.textChannel, `I couldn't recover **${song.title}**, so I'm skipping it.`);
    }
    finishRecovery();
  });
  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    try {
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch {
      destroyQueue(guildId);
    }
  });
  connection.subscribe(player);
  guildQueues.set(guildId, state);
  return state;
}

async function getOrCreateQueue(message) {
  const guildId = message.guild.id;
  const existing = guildQueues.get(guildId);
  if (existing) return existing;
  const pending = guildQueueInitializations.get(guildId);
  if (pending) return pending;

  const initialization = initializeQueue(message).finally(() => {
    if (guildQueueInitializations.get(guildId) === initialization) {
      guildQueueInitializations.delete(guildId);
    }
  });
  guildQueueInitializations.set(guildId, initialization);
  return initialization;
}

const activePrompts = new Set();

function waitForUserChoice(message, validChoices, timeoutMs = 45_000, requesterId = message.author.id) {
  const allowed = new Set(validChoices.map((choice) => String(choice).toLowerCase()));
  return new Promise((resolve) => {
    let settled = false;
    const collector = message.channel.createMessageCollector({
      filter: (reply) => reply.author.id === requesterId && !reply.author.bot,
      time: timeoutMs,
    });
    collector.on('collect', (reply) => {
      const choice = reply.content.trim().toLowerCase();
      if (!allowed.has(choice)) {
        reply.reply(`Choose ${validChoices.join(', ')}.`).catch(() => {});
        return;
      }
      settled = true;
      collector.stop('selected');
      resolve(choice);
    });
    collector.on('end', () => {
      if (!settled) resolve(null);
    });
  });
}

async function askForExternalMatch(state, song) {
  const choices = song.resolutionCandidates || [];
  const requesterId = song.requesterId;
  if (!choices.length || !requesterId) return false;
  const promptKey = `${state.guildId}:${requesterId}`;
  if (activePrompts.has(promptKey)) return false;
  activePrompts.add(promptKey);
  try {
    const options = choices.map((candidate, index) =>
      `**${index + 1}. ${candidate.title}** -- ${candidate.sourceChannel || 'Unknown channel'} -- ${formatDuration(candidate.duration)}${candidate.accepted ? '' : ' -- possible mismatch'}`,
    ).join('\n');
    await logAndSend(state.textChannel,
      `🔎 **I couldn't confirm a close YouTube match for ${song.title}.** <@${requesterId}>, choose **1-${choices.length}**, or **x** to skip.\n${options}`);
    const choice = await waitForUserChoice(
      { channel: state.textChannel, author: { id: requesterId } },
      [...choices.map((_, index) => String(index + 1)), 'x'],
      45_000,
      requesterId,
    );
    if (!choice || choice === 'x') return false;
    const candidate = choices[Number(choice) - 1];
    if (!candidate) return false;
    const resolved = await resolveSong(candidate.url);
    Object.assign(song, resolved, { metadataValidated: true, resolutionState: 'ready' });
    await logAndSend(state.textChannel, `🎶 **Match selected:** ${song.title} -- ${resolved.title}`);
    return true;
  } catch (error) {
    console.error(`[MATCH] Selected alternative failed for ${song.title}:`, errorText(error));
    await logAndSend(state.textChannel, `I couldn't prepare that selected match for **${song.title}**.`);
    return false;
  } finally {
    activePrompts.delete(promptKey);
  }
}

async function enqueueSong(message, song, insertAtFront = false) {
  let state;
  try {
    state = await getOrCreateQueue(message);
  } catch (error) {
    console.error('Error connecting to voice:', error);
    return logAndReply(message, 'I joined, but Discord could not establish the audio connection. Please try again.');
  }

  state.textChannel = message.channel;
  if (state.songs.length >= config.maxQueueSize) {
    return logAndReply(message, `The queue is full (${config.maxQueueSize} songs). Try again later.`);
  }
  const queuedSong = { ...song, requesterId: message.author.id, playbackAttempts: 0 };
  if (insertAtFront) state.songs.unshift(queuedSong);
  else state.songs.push(queuedSong);
  prefetchQueuedSongs(state);
  const action = insertAtFront ? 'Inserted at queue position 1' : 'Queued';
  await logAndReply(message, `📻 **${action}:** ${song.title} -- \`${formatDuration(song.duration)}\``);
  playNext(message.guild.id);
}

async function enqueueSongBatch(message, songs, title, label = 'Playlist') {
  let state;
  try {
    state = await getOrCreateQueue(message);
  } catch (error) {
    console.error(`Error connecting to voice for ${label}:`, error);
    return logAndReply(message, 'I joined, but Discord could not establish the audio connection. Please try again.');
  }

  const availableSlots = Math.max(0, config.maxQueueSize - state.songs.length);
  const songsToAdd = songs.slice(0, availableSlots);
  if (!songsToAdd.length) {
    const reason = availableSlots === 0
      ? `The queue is full (${config.maxQueueSize} songs).`
      : `I could not find any playable songs in that ${label.toLowerCase()}.`;
    return logAndReply(message, reason);
  }

  state.textChannel = message.channel;
  state.songs.push(...songsToAdd.map((song) => ({ ...song, requesterId: message.author.id })));
  prefetchQueuedSongs(state);
  const omitted = songs.length - songsToAdd.length;
  const suffix = omitted > 0 ? ` The queue limit left out ${omitted} song${omitted === 1 ? '' : 's'}.` : '';
  await logAndReply(message, `📻 **${label} queued:** ${songsToAdd.length} songs from **${title}**.${suffix}`);
  playNext(message.guild.id);
}

async function handleSongRequest(message, url, insertAtFront = false) {
  let song;
  try {
    song = await resolveSong(url);
  } catch (error) {
    console.error('Error processing video:', error);
    if (isCookieError(error) && cookieStatus() !== 'active') {
      await notifyOwnerAboutCookieFailure();
      return logAndReply(message, 'That video requires YouTube login and could not be played.');
    }
    return logAndReply(message, 'There was an error trying to play the video.');
  }
  return enqueueSong(message, song, insertAtFront);
}

async function handlePlaylistRequest(message, url) {
  let playlist;
  try {
    playlist = await resolvePlaylist(url, config.maxQueueSize);
  } catch (error) {
    console.error('Error processing playlist:', error);
    if (isCookieError(error) && cookieStatus() !== 'active') {
      await notifyOwnerAboutCookieFailure();
      return logAndReply(message, 'That playlist requires YouTube login and could not be queued.');
    }
    return logAndReply(message, 'There was an error trying to queue the playlist.');
  }

  return enqueueSongBatch(message, playlist.songs, playlist.title);
}

async function handleSearchRequest(message, query, insertAtFront = false) {
  const promptKey = `${message.guild.id}:${message.author.id}`;
  if (activePrompts.has(promptKey)) {
    return logAndReply(message, 'You already have a selection waiting. Reply with a number or `x` first.');
  }
  activePrompts.add(promptKey);
  try {
    let results;
    try {
      results = await searchYouTube(query);
    } catch (error) {
      console.error('Error searching YouTube:', error);
      return logAndReply(message, 'There was an error searching YouTube.');
    }
    if (!results.length) return logAndReply(message, 'I could not find any results for that search.');

    const choices = results.map((result, index) =>
      `**${index + 1}. ${result.title}** -- ${result.sourceChannel} -- ${formatDuration(result.duration)}`,
    ).join('\n');
    const searchAction = insertAtFront ? 'Choose a tune to insert' : 'Choose a tune';
    await logAndReply(message, `🔎 **${searchAction}:** reply with **1-5**, or reply **x** to cancel.\n${choices}`);
    const choice = await waitForUserChoice(message, ['1', '2', '3', '4', '5', 'x']);
    if (!choice) return logAndReply(message, 'Search timed out and was cancelled.');
    if (choice === 'x') return logAndReply(message, 'Search cancelled.');
    const selected = results[Number(choice) - 1];
    if (!selected) return logAndReply(message, 'That result is not available.');
    return handleSongRequest(message, selected.url, insertAtFront);
  } finally {
    activePrompts.delete(promptKey);
  }
}

async function handleSpotifyRequest(message, input) {
  const urls = extractSpotifyUrls(input);
  const trackUrl = urls.find((item) => item.type === 'track');
  const playlistUrl = urls.find((item) => item.type === 'playlist');
  if (!trackUrl && !playlistUrl) {
    return logAndReply(message, 'Provide a valid Spotify track or playlist URL after `-play` or `-p`.');
  }

  let selected = trackUrl || playlistUrl;
  if (trackUrl && playlistUrl) {
    const promptKey = `${message.guild.id}:${message.author.id}`;
    if (activePrompts.has(promptKey)) {
      return logAndReply(message, 'You already have a selection waiting. Reply to it first.');
    }
    activePrompts.add(promptKey);
    let choice;
    try {
      await logAndReply(message,
        '🎛️ **Spotify choice:** reply **1** for the song, **2** for the playlist, or **3** to cancel.');
      choice = await waitForUserChoice(message, ['1', '2', '3']);
    } finally {
      activePrompts.delete(promptKey);
    }
    if (!choice) return logAndReply(message, 'Spotify choice timed out and was cancelled.');
    if (choice === '3') return logAndReply(message, 'Spotify request cancelled.');
    selected = choice === '1' ? trackUrl : playlistUrl;
  }

  if (selected.type === 'track') {
    let preview;
    try {
      preview = await withRecovery(() => getSpotifyPreview(selected.url), {
        label: 'Spotify track lookup', retries: config.metadataRetries,
      });
    } catch (error) {
      console.error('Error processing Spotify track:', error);
      return logAndReply(message, 'There was an error reading that Spotify track.');
    }
    const song = spotifyTrackToQueueSong({
      name: preview.track || preview.title,
      artist: preview.artist,
      duration: preview.duration,
    });
    if (!song) return logAndReply(message, 'I could not read the title from that Spotify track.');
    return enqueueSong(message, song);
  }

  let details;
  try {
    details = await withRecovery(() => getSpotifyDetails(selected.url), {
      label: 'Spotify playlist lookup', retries: config.metadataRetries,
    });
  } catch (error) {
    console.error('Error processing Spotify playlist:', error);
    return logAndReply(message, 'There was an error reading that Spotify playlist.');
  }

  const playlistTitle = details.preview?.title || 'Spotify playlist';
  const spotifySongs = (details.tracks || [])
    .map((track) => spotifyTrackToQueueSong(track, playlistTitle))
    .filter(Boolean)
    .slice(0, config.maxQueueSize);
  if (!spotifySongs.length) return logAndReply(message, 'I could not find any tracks in that Spotify playlist.');

  return enqueueSongBatch(message, spotifySongs, playlistTitle, 'Spotify playlist');
}

async function handleAppleMusicRequest(message, input) {
  const urls = extractAppleMusicUrls(input);
  const trackUrl = urls.find((item) => item.type === 'track');
  const playlistUrl = urls.find((item) => item.type === 'playlist');
  if (!trackUrl && !playlistUrl) {
    return logAndReply(message, 'Provide a valid Apple Music song or playlist URL after `-play` or `-p`.');
  }

  let selected = trackUrl || playlistUrl;
  if (trackUrl && playlistUrl) {
    const promptKey = `${message.guild.id}:${message.author.id}`;
    if (activePrompts.has(promptKey)) return logAndReply(message, 'You already have a selection waiting. Reply to it first.');
    activePrompts.add(promptKey);
    let choice;
    try {
      await logAndReply(message,
        '🎛️ **Apple Music choice:** reply **1** for the song, **2** for the playlist, or **3** to cancel.');
      choice = await waitForUserChoice(message, ['1', '2', '3']);
    } finally {
      activePrompts.delete(promptKey);
    }
    if (!choice) return logAndReply(message, 'Apple Music choice timed out and was cancelled.');
    if (choice === '3') return logAndReply(message, 'Apple Music request cancelled.');
    selected = choice === '1' ? trackUrl : playlistUrl;
  }

  let details;
  try {
    details = await withRecovery(() => readAppleMusic(selected.url, selected.type), {
      label: 'Apple Music lookup', retries: config.metadataRetries,
    });
  } catch (error) {
    console.error('Error processing Apple Music link:', error);
    return logAndReply(message, `There was an error reading that Apple Music ${selected.type === 'track' ? 'song' : 'playlist'}.`);
  }

  if (selected.type === 'track') {
    const song = appleMusicTrackToQueueSong(details);
    if (!song) return logAndReply(message, 'I could not read the title from that Apple Music song.');
    return enqueueSong(message, song);
  }

  const appleSongs = details.tracks
    .map((track) => appleMusicTrackToQueueSong(track, details.title))
    .filter(Boolean)
    .slice(0, config.maxQueueSize);
  if (!appleSongs.length) return logAndReply(message, 'I could not find any tracks in that Apple Music playlist.');

  return enqueueSongBatch(message, appleSongs, details.title, 'Apple Music playlist');
}

function attachmentToQueueSong(attachment) {
  const extensionMatch = /\.[a-z0-9]+$/i.exec(attachment.name || '');
  const extension = extensionMatch?.[0].toLowerCase() || '';
  const contentType = String(attachment.contentType || '').toLowerCase();
  if (!playableAttachmentExtensions.has(extension)) {
    return { error: 'That file type is not supported. Try MP3, M4A, WAV, FLAC, OGG, OPUS, AAC, WMA, WEBM, MP4, MOV, or MKV.' };
  }
  if (contentType && !contentType.startsWith('audio/') && !contentType.startsWith('video/')) {
    return { error: 'That attachment is not identified as an audio or video file.' };
  }
  if (!Number.isFinite(attachment.size) || attachment.size <= 0 || attachment.size > config.maxUploadSize) {
    return { error: `Attachments must be no larger than ${Math.floor(config.maxUploadSize / 1024 / 1024)} MiB.` };
  }

  let attachmentUrl;
  try {
    attachmentUrl = new URL(attachment.url);
  } catch {
    return { error: 'That attachment does not have a valid download URL.' };
  }
  if (attachmentUrl.protocol !== 'https:' || !discordAttachmentHosts.has(attachmentUrl.hostname.toLowerCase())) {
    return { error: 'For safety, file playback accepts only files attached directly to this Discord message.' };
  }

  const title = (attachment.name || 'Uploaded track').replace(/\.[^.]+$/, '').slice(0, 200) || 'Uploaded track';
  return {
    song: {
      title,
      url: attachmentUrl.toString(),
      duration: null,
      discordAttachment: true,
    },
  };
}

async function inspectDiscordAttachmentUrl(input) {
  let attachmentUrl;
  try {
    attachmentUrl = new URL(sanitizeUrlInput(input));
  } catch {
    return { error: 'That is not a valid Discord attachment link.' };
  }
  if (attachmentUrl.protocol !== 'https:' || !discordAttachmentHosts.has(attachmentUrl.hostname.toLowerCase())) {
    return { error: 'For safety, `-fileplay` links must come from Discord attachments.' };
  }

  let name;
  try {
    name = decodeURIComponent(attachmentUrl.pathname.split('/').filter(Boolean).at(-1) || 'Discord upload');
  } catch {
    name = attachmentUrl.pathname.split('/').filter(Boolean).at(-1) || 'Discord upload';
  }

  let response;
  try {
    response = await fetch(attachmentUrl, {
      method: 'HEAD',
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    console.error('Could not inspect Discord attachment link:', errorText(error));
    return { error: 'I could not verify that Discord attachment link.' };
  }
  const finalUrl = new URL(response.url);
  if (!response.ok || finalUrl.protocol !== 'https:' || !discordAttachmentHosts.has(finalUrl.hostname.toLowerCase())) {
    return { error: 'That Discord attachment link is unavailable or no longer valid.' };
  }

  const size = Number(response.headers.get('content-length'));
  if (!Number.isFinite(size) || size <= 0) {
    return { error: 'Discord did not report the file size, so I cannot safely play that link.' };
  }
  return {
    attachment: {
      name,
      contentType: response.headers.get('content-type'),
      size,
      url: finalUrl.toString(),
    },
  };
}

async function handleFilePlayRequest(message, input) {
  if (message.attachments.size && input) {
    return logAndReply(message, 'Use either one attached file or one Discord attachment link, not both.');
  }
  if (!message.attachments.size && !input) {
    return logAndReply(message, 'Attach one media file or paste one Discord attachment link after `-fileplay` or `-fp`.');
  }
  if (message.attachments.size > 1) {
    return logAndReply(message, '`-fileplay` accepts exactly one attached file at a time.');
  }
  let attachment = message.attachments.first();
  if (!attachment) {
    const inspection = await inspectDiscordAttachmentUrl(input);
    if (inspection.error) return logAndReply(message, inspection.error);
    attachment = inspection.attachment;
  }
  const result = attachmentToQueueSong(attachment);
  if (result.error) return logAndReply(message, result.error);
  result.song.duration = await probeAttachmentDuration(result.song.url);
  if (!result.song.duration) {
    console.warn(`[FILEPLAY] Could not determine duration for ${result.song.title}; playback will continue without a total timestamp.`);
  }
  return enqueueSong(message, result.song);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Channel],
});

client.on('messageCreate', async (message) => {
  if (message.author.bot) return;
  if (!message.guild) return handleOwnerDm(message);
  if (!message.content.startsWith(prefix)) return;
  const args = message.content.slice(prefix.length).trim().split(/\s+/);
  const command = args.shift()?.toLowerCase();

  // Testing mode is deliberately quiet for everyone except the configured
  // owner, so public users cannot summon or control the bot while work is in progress.
  if (testingMode && message.author.id !== config.ownerUserId) return;

  if (command === 'test') {
    if (message.author.id !== config.ownerUserId) return;
    return sendPrivateCookieTestResult(message);
  }

  if (command === 'play' || command === 'p') {
    if (!message.member.voice.channel) return logAndReply(message, 'You need to be in a voice channel to play music!');
    const input = args.join(' ').trim();
    if (!input) return logAndReply(message, 'You need to provide a YouTube URL or some search text!');
    let parsedInput;
    try {
      parsedInput = new URL(sanitizeUrlInput(input));
      if (!['http:', 'https:'].includes(parsedInput.protocol)) throw new Error('Unsupported protocol');
    } catch {
      return handleSearchRequest(message, input);
    }
    if (parsedInput.hostname.toLowerCase() === 'open.spotify.com') {
      return handleSpotifyRequest(message, input);
    }
    if (parsedInput.hostname.toLowerCase() === 'music.apple.com') {
      return handleAppleMusicRequest(message, input);
    }
    const playlistType = classifyYouTubePlaylistInput(input);
    if (playlistType === 'playlist') {
      return logAndReply(message, 'That link contains a playlist. Use `-pl <URL>` or `-playlist <URL>` to queue it.');
    }
    if (playlistType === 'ambiguous') {
      const promptKey = `${message.guild.id}:${message.author.id}`;
      if (activePrompts.has(promptKey)) {
        return logAndReply(message, 'You already have a selection waiting. Reply to it first.');
      }
      activePrompts.add(promptKey);
      let choice;
      try {
        await logAndReply(message,
          '🎛️ **Pick what Grunko should play:** reply **1** for only this song, **2** for the whole playlist, or **3** to cancel.');
        choice = await waitForUserChoice(message, ['1', '2', '3']);
      } finally {
        activePrompts.delete(promptKey);
      }
      if (!choice) return logAndReply(message, 'Playlist choice timed out and was cancelled.');
      if (choice === '3') return logAndReply(message, 'Request cancelled.');
      if (choice === '2') return handlePlaylistRequest(message, input);
    }
    return handleSongRequest(message, input);
  }

  if (command === 'playlist' || command === 'pl') {
    if (!message.member.voice.channel) return logAndReply(message, 'You need to be in a voice channel to queue a playlist!');
    const url = args[0];
    if (!url) return logAndReply(message, 'You need to provide a YouTube playlist URL!');
    return handlePlaylistRequest(message, url);
  }

  if (command === 'insert' || command === 'i') {
    if (!message.member.voice.channel) return logAndReply(message, 'You need to be in a voice channel to insert music!');
    const input = args.join(' ').trim();
    if (!input) return logAndReply(message, 'Provide one YouTube song URL or some search text after `-insert`.');
    let parsedInput;
    try {
      parsedInput = new URL(sanitizeUrlInput(input));
      if (!['http:', 'https:'].includes(parsedInput.protocol)) throw new Error('Unsupported protocol');
    } catch {
      return handleSearchRequest(message, input, true);
    }
    if (parsedInput.hostname.toLowerCase() === 'open.spotify.com') {
      return logAndReply(message, '`-insert` currently accepts one YouTube song URL, not Spotify links.');
    }
    if (parsedInput.hostname.toLowerCase() === 'music.apple.com') {
      return logAndReply(message, '`-insert` currently accepts one YouTube song URL, not Apple Music links.');
    }
    if (classifyYouTubePlaylistInput(input) === 'playlist') {
      return logAndReply(message, '`-insert` accepts one song only, not a dedicated playlist.');
    }
    return handleSongRequest(message, input, true);
  }

  if (command === 'fileplay' || command === 'fp') {
    if (!message.member.voice.channel) return logAndReply(message, 'You need to be in a voice channel to play an attached file!');
    return handleFilePlayRequest(message, args.join(' ').trim());
  }

  if (command === 'skip' || command === 's') {
    const state = guildQueues.get(message.guild.id);
    if (!state?.nowPlaying) return logAndReply(message, 'There is no song currently playing to skip!');
    const generation = state.current?.generation;
    if (state.current) state.current.intentionalStop = true;
    state.current?.cleanup();
    state.player.stop(true);
    finishCurrent(message.guild.id, generation);
    return logAndReply(message, '⏭️ **Skipping:** bringing up the next song.');
  }

  if (command === 'leave' || command === 'l') {
    if (!guildQueues.has(message.guild.id)) return logAndReply(message, 'I am not in a voice channel.');
    await destroyQueue(message.guild.id);
    return logAndReply(message, '👋 **Grunko has left the stage:** voice disconnected and queue cleared.');
  }

  if (command === 'clear') {
    const state = guildQueues.get(message.guild.id);
    if (!state?.songs.length) {
      return logAndReply(message, '📜 **Grunko Queue:** no upcoming songs need clearing.');
    }
    const clearedCount = state.songs.length;
    state.songs.length = 0;
    return logAndReply(message,
      `📜 **Grunko Queue cleared:** removed ${clearedCount} upcoming song${clearedCount === 1 ? '' : 's'}. The current song will keep playing.`);
  }

  if (command === 'shuffle') {
    const state = guildQueues.get(message.guild.id);
    if (!state?.songs.length) return logAndReply(message, '📜 **Grunko Queue:** nothing is waiting to be shuffled.');
    for (let i = state.songs.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [state.songs[i], state.songs[j]] = [state.songs[j], state.songs[i]];
    }
    return logAndReply(message, '🔀 **Grunko Queue shuffled!**');
  }

  if (command === 'queue' || command === 'q') {
    const state = guildQueues.get(message.guild.id);
    if (!state?.songs.length) return logAndReply(message, '📜 **Grunko Queue:** no songs are waiting in the wings.');
    if (state.songs.length > 10) {
      console.log(`[BOT → ${message.guild.name}#${message.channel.name}] Displaying paginated queue.`);
      return message.reply(buildQueueEmbed(message.guild.id, 0))
        .catch((error) => console.error('Could not send paginated queue:', error));
    }
    return sendQueue(message, state.songs);
  }

  if (command === 'playing' || command === 'np') {
    const state = guildQueues.get(message.guild.id);
    const song = state?.nowPlaying;
    if (!song) return logAndReply(message, '🎶 **Grunko is quiet:** no song is currently playing.');
    return logAndReply(message, `🎶 **Grunko is playing:** ${song.title} -- \`${playbackProgress(state)}\``);
  }

  if (command === 'help' || command === 'h') {
    return logAndReply(message,
      '🎛️ **Grunko Music Commands**\n\n' +
      '**Start the show**\n' +
      '`-play` / `-p` `<text or URL>` -- Search or play YouTube, Spotify, and Apple Music\n' +
      '`-playlist` / `-pl` `<YouTube URL>` -- Queue a dedicated YouTube playlist\n' +
      '`-fileplay` / `-fp` + attachment or Discord link -- Play one uploaded media file\n\n' +
      '**Shape the queue**\n' +
      '`-insert` / `-i` `<text or URL>` -- Put one YouTube song next in line\n' +
      '`-skip` / `-s` -- Move to the next song\n' +
      '`-clear` -- Remove upcoming songs without stopping the current song\n' +
      '`-shuffle` -- Shuffle upcoming songs\n' +
      '`-queue` / `-q` -- Show upcoming songs\n\n' +
      '**Stage controls**\n' +
      '`-playing` / `-np` -- Show the current song and timestamp\n' +
      '`-leave` / `-l` -- Leave voice and clear the queue\n' +
      '`-help` / `-h` -- Show this command board');
  }
});

client.on('interactionCreate', async (interaction) => {
  if (!interaction.isButton() || !interaction.customId.startsWith('queue:')) return;
  const match = /^queue:(\d+):(-?\d+)$/.exec(interaction.customId);
  if (!match || interaction.guildId !== match[1]) {
    return interaction.reply({ content: '📜 That Grunko Queue control is no longer valid.', ephemeral: true });
  }
  const page = Number.parseInt(match[2], 10);
  try {
    await interaction.update(buildQueueEmbed(interaction.guildId, page));
  } catch (error) {
    console.error('Could not update paginated queue:', error);
    if (!interaction.replied && !interaction.deferred) {
      await interaction.reply({ content: '⚠️ Grunko could not update that queue page.', ephemeral: true }).catch(() => {});
    }
  }
});

client.on('voiceStateUpdate', (oldState, newState) => {
  // Ignore mute/deafen changes and the bot's own connection events. The voice
  // connection handler already owns recovery when Discord moves or drops us.
  if (oldState.channelId === newState.channelId || oldState.id === client.user?.id) return;

  const guildId = oldState.guild.id;
  const state = guildQueues.get(guildId);
  if (!state || oldState.channelId !== state.voiceChannelId) return;

  const voiceChannel = oldState.guild.channels.cache.get(state.voiceChannelId);
  const hasHumanListener = voiceChannel?.members.some((member) => !member.user.bot);
  if (hasHumanListener) return;

  announceAutomaticDisconnect(
    guildId,
    '👋 **Grunko has left the stage:** everyone left the voice channel.',
    `No human listeners remain in ${voiceChannel?.name || state.voiceChannelId}; leaving immediately.`,
  ).catch((error) => {
    console.error('[VOICE] Could not leave an empty voice channel:', errorText(error));
  });
});

const restartTimers = [];
let isShuttingDown = false;

async function notifyActiveServers(content) {
  const sends = [];
  for (const [guildId, state] of guildQueues) {
    const channel = state.textChannel;
    if (!channel?.send) continue;
    sends.push(channel.send(content).then(() => {
      console.log(`[RESTART] Sent maintenance notice to active server ${guildId}.`);
    }).catch((error) => {
      console.error(`[RESTART] Could not send maintenance notice to active server ${guildId}:`, errorText(error));
    }));
  }
  await Promise.all(sends);
}

function easternParts(date) {
  const values = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23',
  }).formatToParts(date);
  return Object.fromEntries(values.filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)]));
}

function easternDateTimeToUtc(parts) {
  const target = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second || 0);
  let guess = target;
  for (let attempt = 0; attempt < 3; attempt++) {
    const local = easternParts(new Date(guess));
    const represented = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second);
    guess += target - represented;
  }
  return new Date(guess);
}

function nextEasternRestartTime(now = new Date()) {
  const local = easternParts(now);
  let target = easternDateTimeToUtc({ ...local, hour: 6, minute: 0, second: 0 });
  if (target <= now) {
    const nextDay = new Date(Date.UTC(local.year, local.month - 1, local.day + 1));
    target = easternDateTimeToUtc({
      year: nextDay.getUTCFullYear(), month: nextDay.getUTCMonth() + 1, day: nextDay.getUTCDate(),
      hour: 6, minute: 0, second: 0,
    });
  }
  return target;
}

function saveRestartNoticeTargets() {
  const channels = [...guildQueues.values()]
    .map((state) => state.textChannel)
    .filter((channel) => channel?.id && channel.guild?.id)
    .map((channel) => ({ guildId: channel.guild.id, channelId: channel.id }));
  const unique = [...new Map(channels.map((item) => [item.guildId, item])).values()];
  fs.writeFileSync(config.restartNoticeStatePath, JSON.stringify({ channels: unique }, null, 2), { mode: 0o600 });
  return unique;
}

async function sendRestartReturnNotices() {
  let saved;
  try {
    if (!fs.existsSync(config.restartNoticeStatePath)) return;
    saved = JSON.parse(fs.readFileSync(config.restartNoticeStatePath, 'utf8'));
  } catch (error) {
    console.error('[RESTART] Could not read saved restart notice targets:', errorText(error));
    return;
  }

  const failed = [];
  for (const item of saved.channels || []) {
    try {
      const channel = await client.channels.fetch(item.channelId);
      if (!channel?.send || channel.guildId !== item.guildId) throw new Error('Saved channel is unavailable or no longer belongs to its server.');
      await channel.send('✅ **Grunko is back online** after scheduled maintenance.');
      console.log(`[RESTART] Sent return notice to active server ${item.guildId}.`);
    } catch (error) {
      failed.push(item);
      console.error(`[RESTART] Could not send return notice to active server ${item.guildId}:`, errorText(error));
    }
  }
  try {
    if (failed.length) fs.writeFileSync(config.restartNoticeStatePath, JSON.stringify({ channels: failed }, null, 2), { mode: 0o600 });
    else fs.unlinkSync(config.restartNoticeStatePath);
  } catch (error) {
    console.error('[RESTART] Could not update saved restart notice targets:', errorText(error));
  }
}

async function performDailyRestart() {
  if (isShuttingDown) return;
  console.log('[RESTART] Daily 6:00 AM Eastern restart is starting.');
  await notifyActiveServers('🔄 **Grunko is restarting now** for daily maintenance. I’ll be back shortly.');
  const targets = saveRestartNoticeTargets();
  console.log(`[RESTART] Saved ${targets.length} active-server return notice target(s).`);
  await shutdown(75);
}

function scheduleDailyRestart() {
  for (const timer of restartTimers) clearTimeout(timer);
  restartTimers.length = 0;
  const target = nextEasternRestartTime();
  const warnings = [
    [60 * 60_000, '⏰ **Grunko will restart in 1 hour** for daily maintenance.'],
    [30 * 60_000, '⏰ **Grunko will restart in 30 minutes** for daily maintenance.'],
    [5 * 60_000, '⏰ **Grunko will restart in 5 minutes** for daily maintenance.'],
    [60_000, '⏰ **Grunko will restart in 1 minute** for daily maintenance.'],
  ];
  for (const [offset, message] of warnings) {
    const delay = target.getTime() - offset - Date.now();
    if (delay >= 0) {
      const timer = setTimeout(() => notifyActiveServers(message), delay);
      timer.unref();
      restartTimers.push(timer);
    }
  }
  const restartDelay = Math.max(0, target.getTime() - Date.now());
  const timer = setTimeout(() => performDailyRestart().catch((error) => {
    console.error('[RESTART] Scheduled restart failed; watchdog will recover the bot:', errorText(error));
    shutdown(1);
  }), restartDelay);
  timer.unref();
  restartTimers.push(timer);
  console.log(`[RESTART] Daily restart scheduled for ${target.toLocaleString('en-US', { timeZone: 'America/New_York' })} Eastern.`);
}

client.once('clientReady', () => {
  console.log(`Logged in as ${client.user.tag}`);
  updateBotPresence();
  presenceTimer = setInterval(updateBotPresence, 60_000);
  presenceTimer.unref();
  sendRestartReturnNotices().catch((error) => console.error('[RESTART] Return notice processing failed:', errorText(error)));
  scheduleDailyRestart();
  updateYtdlp('startup maintenance');
  setInterval(() => updateYtdlp('scheduled daily maintenance'), config.ytdlpUpdateInterval).unref();
});
client.on('error', (error) => console.error('Discord client error:', error));

async function shutdown(code = 0) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  if (presenceTimer) clearInterval(presenceTimer);
  for (const timer of restartTimers) clearTimeout(timer);
  await Promise.all([...guildQueues.keys()].map((id) => destroyQueue(id).catch((error) => {
    console.error(`[RESTART] Could not close voice session for ${id}:`, errorText(error));
  })));
  client.destroy();
  process.exit(code);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('uncaughtException', (error) => {
  if (isExpectedPipeError(error)) {
    console.log(`[RECOVERY] Contained an expected pipe closure: ${errorText(error)}`);
    return;
  }
  console.error('[FATAL] Uncaught exception; watchdog will restart the bot:', error);
  shutdown(1);
});
process.on('unhandledRejection', (error) => {
  console.error('[FATAL] Unhandled rejection; watchdog will restart the bot:', error);
  shutdown(1);
});

client.login(readToken()).catch((error) => {
  console.error('Discord login failed:', error.message);
  process.exitCode = 1;
});
