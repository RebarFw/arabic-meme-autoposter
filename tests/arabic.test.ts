import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { withoutMentions } from '../src/caption';
import { BufferClient } from '../src/buffer';
import { TikTokPublicPageDownloader } from '../src/downloaders';
import { enqueue, maintenance, processJob, retryRejectedDelivery, saveSetting, settings } from '../src/jobs';
import { parseApiMessage } from '../src/instagram-api';
import { pollInstagram } from '../src/instagram-polling';
import { acceptOwnerSetup, finishOwnerSetup, importOwnerSetup, ownerSetupStatus, startOwnerSetup } from '../src/owner-setup';
import { approvedSenders } from '../src/senders';
import { tiktokVideoUrl } from '../src/security';
import { apifyGuardResponse } from './apify-fixture';
import type { Channel, Env, ReelSource } from '../src/types';

const bindings = (): Env => ({ ...env, META_ACCESS_TOKEN: 'fake-meta', BUFFER_API_KEY: 'fake-buffer' });
const channels: Channel[] = [
  { id: 'ig', service: 'instagram', name: 'arabic_ig', serviceId: '222', organizationId: 'org', isDisconnected: false, isLocked: false },
  { id: 'tt', service: 'tiktok', name: 'arabic_tt', serviceId: 'tiktok-id', organizationId: 'org', isDisconnected: false, isLocked: false, metadata: { defaultToReminders: false } },
];
const mp4 = new Uint8Array([0,0,0,24,102,116,121,112,105,115,111,109,0,0,0,0,105,115,111,109,109,112,52,50]);
const originalCaption = '  عنوان الفيديو 😂 @creator.one\n\nمع @friend_2! #الأصل #Original  ';
const copiedCaption = '  عنوان الفيديو 😂 \n\nمع ! #الأصل #Original  ';
const source = (senderId = '111', messageId = 'message-a', shortcode = 'SameReel'): ReelSource => ({ senderId, messageId, recipientId: '222', timestamp: Date.now(), kind: 'reel', reelUrl: `https://www.instagram.com/reel/${shortcode}/`, attachmentUrl: 'https://lookaside.fbsbx.com/reel.mp4', title: originalCaption });
const empty = (): Env => ({ ...bindings(), OWNER_IG_SENDER_ID: undefined, FRIEND_IG_SENDER_ID: undefined });
const setupPayload = (text: string, sender = '111') => ({ object: 'instagram', entry: [{ id: '222', messaging: [{ sender: { id: sender }, recipient: { id: '222' }, timestamp: Date.now(), message: { mid: crypto.randomUUID(), text } }] }] });

beforeEach(async () => {
  await env.DB.batch(['message_tombstones', 'deliveries', 'jobs', 'settings', 'apify_budget'].map(table => env.DB.prepare(`DELETE FROM ${table}`)));
  const page = await env.MEDIA.list(); if (page.objects.length) await env.MEDIA.delete(page.objects.map(o => o.key));
  await saveSetting(env, 'recipient_ids', ['222']); await saveSetting(env, 'channels', channels);
});
afterEach(() => vi.restoreAllMocks());

function socialMock(failTiktok = false, expectedCaption = copiedCaption) {
  const created: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (String(input).includes('fbsbx.com')) return new Response(mp4, { headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(mp4.length) } });
    const body = JSON.parse(String(init?.body));
    if (body.query.includes('organizations')) return Response.json({ data: { account: { organizations: [{ id: 'org' }] } } });
    if (body.query.includes('query Channels')) return Response.json({ data: { channels } });
    if (body.query.includes('mutation')) {
      expect(body.variables.input.text).toBe(expectedCaption);
      const service = body.variables.input.channelId;
      created.push(service);
      if (failTiktok && service === 'tt') return Response.json({ data: { createPost: { __typename: 'InvalidInputError', message: 'rejected' } } });
      return Response.json({ data: { createPost: { __typename: 'PostActionSuccess', post: { id: 'post-' + service, status: 'sending', schedulingType: 'automatic' } } } });
    }
    return Response.json({ data: { post: { id: body.variables.input.id, status: 'sent', schedulingType: 'automatic' } } });
  });
  return created;
}

describe('exact two-person allowlist and permanent Reel deduplication', () => {
  it.each(['111', '777'])('accepts sender %s from Meta and creates one job', async sender => {
    const message = { id: 'dm-' + sender, created_time: new Date().toISOString(), from: { id: sender, username: 'untrusted' }, to: { data: [{ id: '222' }] }, shares: { data: [{ link: 'https://www.instagram.com/reel/SameReel/' }] } };
    const parsed = parseApiMessage(message, approvedSenders(bindings()), ['222'], 0);
    expect(parsed).toHaveLength(1);
    await enqueue(bindings(), parsed[0]!);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM jobs').first('n')).toBe(1);
  });
  it('ignores an unknown sender even if they copy an approved username', async () => {
    const message = { id: 'stranger', created_time: new Date().toISOString(), from: { id: '999', username: 'rebarfw' }, to: { data: [{ id: '222' }] }, shares: { data: [{ link: 'https://www.instagram.com/reel/SameReel/' }] } };
    expect(parseApiMessage(message, approvedSenders(bindings()), ['222'], 0)).toEqual([]);
    await expect(enqueue(bindings(), source('999'))).rejects.toThrow('sender_not_authorized');
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM jobs').first('n')).toBe(0);
  });
  it('publishes a Reel once across both approved people, duplicate deliveries and simultaneous retries', async () => {
    const creates = socialMock();
    const requests = [source(), source('777', 'message-b'), source('111', 'message-c')];
    const ids = await Promise.all(requests.map(item => enqueue(bindings(), item)));
    expect(new Set(ids).size).toBe(1);
    await Promise.all(ids.map(id => processJob(bindings(), id)));
    expect(creates.sort()).toEqual(['ig', 'tt']);
    await env.DB.prepare('UPDATE jobs SET next_run_at=0').run();
    await processJob(bindings(), ids[0]!);
    expect(await env.DB.prepare('SELECT state FROM jobs').first('state')).toBe('completed');
    expect(await env.MEDIA.head(`arabic-meme-autoposter/${ids[0]}.mp4`)).toBeNull();
    // Erasing source contents does not erase either kind of tombstone.
    await env.DB.prepare('UPDATE jobs SET updated_at=?').bind(Date.now() - 49 * 3600_000).run();
    await maintenance({ ...bindings(), BUFFER_API_KEY: undefined });
    expect(await env.DB.prepare('SELECT source_json FROM jobs').first('source_json')).toBeNull();
    expect(await enqueue(bindings(), source('777', 'message-d'))).toBe(ids[0]);
    await processJob(bindings(), ids[0]!);
    expect(creates).toHaveLength(2);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM jobs').first('n')).toBe(1);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM message_tombstones').first('n')).toBe(4);
  });
  it('never duplicates the successful network after a failure on the other network', async () => {
    const creates = socialMock(true), id = await enqueue(bindings(), source('777'));
    await processJob(bindings(), id);
    await env.DB.prepare('UPDATE jobs SET next_run_at=0').run();
    await processJob(bindings(), id); await processJob(bindings(), id);
    expect(creates.sort()).toEqual(['ig', 'tt']);
    expect(await env.DB.prepare('SELECT state FROM jobs').first('state')).toBe('failed');
    expect(await env.MEDIA.head(`arabic-meme-autoposter/${id}.mp4`)).toBeNull();
  });
  it('recovers only a definitively rejected network with one concurrent retry and keeps the sent post and tombstones', async () => {
    socialMock(true);
    const id = await enqueue(bindings(), source());
    await processJob(bindings(), id);
    await env.DB.prepare('UPDATE jobs SET next_run_at=0').run();
    await processJob(bindings(), id);
    const original = await env.DB.prepare("SELECT * FROM deliveries WHERE service='instagram'").first();
    const creates = socialMock();
    const attempts = await Promise.allSettled([retryRejectedDelivery(bindings(), id, 'tiktok'), retryRejectedDelivery(bindings(), id, 'tiktok')]);
    expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    await processJob(bindings(), id);
    await env.DB.prepare('UPDATE jobs SET next_run_at=0').run();
    await processJob(bindings(), id);
    expect(creates).toEqual(['tt']);
    expect(await env.DB.prepare("SELECT * FROM deliveries WHERE service='instagram'").first()).toEqual(original);
    expect(await env.DB.prepare('SELECT state FROM jobs').first('state')).toBe('completed');
    expect(await env.MEDIA.head(`arabic-meme-autoposter/${id}.mp4`)).toBeNull();
    expect(await enqueue(bindings(), source('777', 'repeat-from-friend'))).toBe(id);
    expect(await env.DB.prepare('SELECT COUNT(*) FROM jobs').first('COUNT(*)')).toBe(1);
    expect(await env.DB.prepare('SELECT COUNT(*) FROM message_tombstones').first('COUNT(*)')).toBe(2);
  });
  it.each([
    ['unknown', null, 'buffer_create_unknown'],
    ['submitting', null, null],
    ['failed', 'possibly-created', 'buffer_create_rejected_input'],
    ['failed', null, 'buffer_publish_failed'],
  ])('refuses recovery for %s or any possibly created post', async (state, postId, code) => {
    socialMock(true);
    const id = await enqueue(bindings(), source());
    await processJob(bindings(), id);
    await env.DB.prepare('UPDATE jobs SET next_run_at=0').run();
    await processJob(bindings(), id);
    await env.DB.prepare("UPDATE deliveries SET state=?,post_id=?,error_code=? WHERE service='tiktok'").bind(state, postId, code).run();
    const creates = socialMock();
    await expect(retryRejectedDelivery(bindings(), id, 'tiktok')).rejects.toThrow('delivery_retry_not_safe');
    expect(creates).toEqual([]);
    expect(await env.DB.prepare('SELECT state FROM jobs').first('state')).toBe('failed');
    expect(await env.MEDIA.head(`arabic-meme-autoposter/${id}.mp4`)).toBeNull();
  });
  it('refuses a stale or no-longer-approved source and rechecks the successful remote post', async () => {
    socialMock(true);
    const input = source(), id = await enqueue(bindings(), input);
    await processJob(bindings(), id);
    await env.DB.prepare('UPDATE jobs SET next_run_at=0').run();
    await processJob(bindings(), id);
    await expect(retryRejectedDelivery({ ...bindings(), OWNER_IG_SENDER_ID: '888' }, id, 'tiktok')).rejects.toThrow('delivery_retry_not_safe');
    await env.DB.prepare('UPDATE jobs SET source_json=?').bind(JSON.stringify({ ...input, timestamp: Date.now() - 49 * 3600_000 })).run();
    await expect(retryRejectedDelivery(bindings(), id, 'tiktok')).rejects.toThrow('delivery_retry_not_safe');
    await env.DB.prepare('UPDATE jobs SET source_json=?').bind(JSON.stringify(input)).run();
    socialMock();
    vi.spyOn(BufferClient.prototype, 'post').mockResolvedValue({ id: 'post-ig', status: 'error', schedulingType: 'automatic' });
    await expect(retryRejectedDelivery(bindings(), id, 'tiktok')).rejects.toThrow('delivery_retry_not_safe');
    expect(await env.DB.prepare("SELECT state FROM deliveries WHERE service='tiktok'").first('state')).toBe('failed');
  });
  it('requires two distinct IDs and keeps publishing closed during partial setup', async () => {
    expect(() => approvedSenders({ ...bindings(), FRIEND_IG_SENDER_ID: '111' })).toThrow('invalid_sender_allowlist');
    await expect(enqueue({ ...bindings(), FRIEND_IG_SENDER_ID: undefined }, source())).rejects.toThrow('sender_not_authorized');
    const fetcher = vi.spyOn(globalThis, 'fetch');
    await pollInstagram({ ...bindings(), INGEST_MODE: 'polling', FRIEND_IG_SENDER_ID: undefined });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('bounds and fairly polls both 1-to-1 conversations with one shared D1 state', async () => {
    const active = { ...bindings(), INGEST_MODE: 'polling' as const };
    await saveSetting(env, 'instagram_poll', { startedAt: Date.now() - 60000, seen: [] });
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/me/conversations')) return Response.json({ data: [{ id: 'conversation-' + url.searchParams.get('user_id') }] });
      if (url.pathname.includes('/conversation-')) return Response.json({ messages: { data: Array.from({ length: 4 }, (_, i) => ({ id: url.pathname.split('/').at(-1) + '-message-' + i, created_time: new Date(Date.now() - 1000).toISOString() })) } });
      // Even copied usernames in an approved conversation cannot authorize a stranger.
      return Response.json({ id: url.pathname.split('/').at(-1), created_time: new Date().toISOString(), from: { id: '999', username: 'rebarfw' }, to: { data: [{ id: '222' }] }, shares: { data: [{ link: 'https://www.instagram.com/reel/SameReel/' }] } });
    });
    await pollInstagram(active);
    const first = await settings<{ inspected: number; seen: string[]; nextSender: number }>(env, 'instagram_poll');
    expect(first).toMatchObject({ inspected: 6, nextSender: 1 }); expect(first!.seen).toHaveLength(6);
    await env.DB.prepare("UPDATE settings SET value=json_set(value,'$.nextAt',0) WHERE key='instagram_poll'").run();
    await pollInstagram(active);
    expect((await settings<{ inspected: number; seen: string[] }>(env, 'instagram_poll'))).toMatchObject({ inspected: 2 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'instagram_poll%'").first('n')).toBe(1);
    fetcher.mockClear();
    await env.DB.prepare("UPDATE settings SET value=json_set(value,'$.nextAt',0) WHERE key='instagram_poll'").run();
    await pollInstagram(active);
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM jobs').first('n')).toBe(0);
  });
});

describe('independent, one-time sender setup proofs', () => {
  it('binds both people separately, rejects a third slot and does not authorize a display name', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ id: '222', user_id: '222', username: 'arabic_ig' }));
    const a = await startOwnerSetup(empty(), 'owner'), b = await startOwnerSetup(empty(), 'friend');
    expect(a.message).not.toBe(b.message);
    await acceptOwnerSetup(empty(), setupPayload(a.message, '111'));
    expect((await ownerSetupStatus(empty(), 'friend')).matched).toBe(false);
    expect(await acceptOwnerSetup(empty(), setupPayload(b.message, '111'))).toBe(false);
    expect(await acceptOwnerSetup(empty(), setupPayload(b.message, '777'))).toBe(true);
    const installed = { ...empty(), OWNER_IG_SENDER_ID: '111', FRIEND_IG_SENDER_ID: '777' };
    await finishOwnerSetup(installed, 'owner'); await finishOwnerSetup(installed, 'friend');
    expect(approvedSenders(installed)).toEqual(['111', '777']);
    expect(await settings(installed, 'owner_setup')).toBeNull(); expect(await settings(installed, 'friend_setup')).toBeNull();
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM jobs').first('n')).toBe(0);
    const ctx = createExecutionContext();
    const response = await worker.fetch(new Request('https://worker.example/admin/owner/start?slot=third', { method: 'POST', headers: { Authorization: 'Bearer test-admin' } }), installed, ctx);
    await waitOnExecutionContext(ctx); expect(response.status).toBe(503);
  });
  it('cannot import a self-chosen challenge, a stale proof or a replaced challenge', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ id: '222', username: 'arabic_ig' }));
    await expect(importOwnerSetup({ ...empty(), INGEST_MODE: 'polling' }, { challengeHash: 'a'.repeat(64) }, 'friend')).rejects.toThrow('owner_setup_expired');
    expect(fetcher).not.toHaveBeenCalled();
    await startOwnerSetup(empty(), 'friend');
    await env.DB.prepare("UPDATE settings SET value=json_set(value,'$.expiresAt',0) WHERE key='friend_setup'").run();
    await expect(importOwnerSetup({ ...empty(), INGEST_MODE: 'polling' }, { challengeHash: 'a'.repeat(64) }, 'friend')).rejects.toThrow('owner_setup_expired');
  });
});

describe('Arabic captions, Buffer identity and secret protection', () => {
  it.each([
    ['Video could not be read from its URL https://secret.example/PRIVATE_TOKEN_DO_NOT_LOG', 'buffer_create_rejected_media'],
    ['Too many hashtags PRIVATE_TOKEN_DO_NOT_LOG', 'buffer_create_rejected_hashtags'],
  ])('reports a fixed rejection reason without echoed contents', async (message, code) => {
    const logger = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: { createPost: { __typename: 'InvalidInputError', message } } }));
    await expect(new BufferClient(bindings()).publish('tt', 'tiktok', 'caption', 'https://worker.example/media')).rejects.toThrow(code);
    expect(JSON.stringify(logger.mock.calls)).not.toContain('PRIVATE_TOKEN_DO_NOT_LOG');
  });
  it.each([
    [originalCaption, copiedCaption],
    ['(@one), @two! @three. @a.b #same', '(), ! .  #same'],
    ['@.creator @__name @123 @a..b... #Keep', '   ... #Keep'],
    ['@one@two\r\n@THREE_4\t#ثابت', '\r\n\t#ثابت'],
    ['أهلاً @صديق و @école2 #ضحك', 'أهلاً  و  #ضحك'],
    ['  no mentions…\r\n#Original #Original\t', '  no mentions…\r\n#Original #Original\t'],
    ['@creator', ''],
    ['', ''],
    ['at @ 5:00 #time', 'at @ 5:00 #time'],
  ])('removes only mention spans from %j and never generates text or hashtags', (original, expected) => {
    expect(withoutMentions(original)).toBe(expected);
    expect(withoutMentions(expected)).toBe(expected);
  });
  it('replaces an old generated caption when downloading and preserves more than 1000 source characters', async () => {
    const title = 'أ'.repeat(1200) + '\n@creator #Original';
    const creates = socialMock(false, 'أ'.repeat(1200) + '\n #Original');
    const parsed = parseApiMessage({ id: 'long-caption', created_time: new Date().toISOString(), from: { id: '111' }, to: { data: [{ id: '222' }] }, shares: { data: [{ type: 'reel', url: 'https://lookaside.fbsbx.com/reel.mp4', name: title }] } }, approvedSenders(bindings()), ['222'], 0)[0]!;
    expect(parsed.title).toBe(title);
    const id = await enqueue(bindings(), parsed);
    await env.DB.prepare('UPDATE jobs SET caption=? WHERE id=?').bind('old generated text #fyp', id).run();
    await processJob(bindings(), id);
    expect(creates.sort()).toEqual(['ig', 'tt']);
    expect(await env.DB.prepare('SELECT caption FROM jobs WHERE id=?').bind(id).first('caption')).toBe('أ'.repeat(1200) + '\n #Original');
  });
  it('publishes an explicitly empty original caption without adding text or hashtags', async () => {
    const creates = socialMock(false, '');
    const id = await enqueue(bindings(), { ...source(), title: '' });
    await processJob(bindings(), id);
    expect(creates.sort()).toEqual(['ig', 'tt']);
  });
  it('holds a captionless download without storing media or creating posts', async () => {
    const creates = socialMock();
    const id = await enqueue(bindings(), { ...source(), reelUrl: undefined, title: undefined });
    await processJob(bindings(), id);
    expect(creates).toEqual([]);
    expect(await env.DB.prepare('SELECT state,caption,error_code FROM jobs WHERE id=?').bind(id).first()).toEqual({ state: 'pending', caption: null, error_code: 'source_caption_unavailable' });
    expect(await env.DB.prepare('SELECT COUNT(*) FROM deliveries').first('COUNT(*)')).toBe(0);
    expect(await env.MEDIA.head(`arabic-meme-autoposter/${id}.mp4`)).toBeNull();
  });
  it('fails closed for an incorrect, disconnected or reminder-only Buffer pair', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch');
    const pinned: Env = { ...bindings(), EXPECTED_INSTAGRAM_CHANNEL_ID: 'ig', EXPECTED_TIKTOK_CHANNEL_ID: 'tt', EXPECTED_INSTAGRAM_USERNAME: 'arabic_ig', EXPECTED_TIKTOK_USERNAME: 'arabic_tt' };
    for (const pair of [channels.map(c => ({ ...c, id: 'wrong' })), channels.map(c => ({ ...c, isDisconnected: true })), channels.map(c => ({ ...c, metadata: { defaultToReminders: true } }))]) {
      fetcher.mockImplementation(async (_input, init) => JSON.parse(String(init?.body)).query.includes('organizations') ? Response.json({ data: { account: { organizations: [{ id: 'org' }] } } }) : Response.json({ data: { channels: pair } }));
      await expect(new BufferClient(pinned).discoverChannels()).rejects.toThrow();
    }
    fetcher.mockClear();
    await expect(new BufferClient(pinned).publish('wrong', 'instagram', 'caption', 'https://worker.example/media')).rejects.toThrow('buffer_channel_identity_mismatch');
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('does not expose credential-bearing provider errors in logs or API responses', async () => {
    const sentinel = 'PRIVATE_TOKEN_DO_NOT_LOG';
    const logger = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ errors: [{ message: sentinel }], data: null }));
    const ctx = createExecutionContext();
    const response = await worker.fetch(new Request('https://worker.example/admin/setup', { method: 'POST', headers: { Authorization: 'Bearer test-admin' } }), { ...bindings(), BUFFER_API_KEY: sentinel }, ctx);
    await waitOnExecutionContext(ctx);
    expect(await response.text()).not.toContain(sentinel);
    expect(JSON.stringify(logger.mock.calls)).not.toContain(sentinel);
  });
});

describe('TikTok video links received through approved Instagram DMs', () => {
  const link = 'https://www.tiktok.com/@creator/video/7361299999999999999';
  const short = 'https://vt.tiktok.com/ZSkExample/';
  const dm = (text: string, sender = '111', mid = crypto.randomUUID()) => ({
    id: mid, from: { id: sender }, to: { data: [{ id: '222' }] },
    created_time: new Date().toISOString(), message: text, shares: { data: [] },
  });

  it('canonicalizes public TikTok links and rejects impostor hosts, non-video pages and conflicting videos', () => {
    expect(tiktokVideoUrl(link + '?utm_source=copy')).toBe(link);
    expect(tiktokVideoUrl(short + '?share=1')).toBe(short);
    for (const url of [
      'https://tiktok.com.evil.example/@creator/video/7361299999999999999',
      'http://www.tiktok.com/@creator/video/7361299999999999999',
      'https://www.tiktok.com/@creator',
      'https://www.tiktok.com/@creator/photo/7361299999999999999',
      'https://vt.tiktok.com/redirect/to/evil',
    ]) expect(tiktokVideoUrl(url)).toBeUndefined();
    expect(parseApiMessage(dm(link + ' ' + short), '111', ['222'], 0)).toEqual([]);
    expect(parseApiMessage(dm(link), '999', ['222'], 0)).toEqual([]);
  });

  it('accepts TikTok text links and native link-only shares only from allowed senders', () => {
    expect(parseApiMessage(dm('Watch ' + link + '?lang=en'), '111', ['222'], 0)[0])
      .toMatchObject({ kind: 'tiktok', tiktokUrl: link, recipientId: '222' });
    expect(parseApiMessage(dm('Watch ' + short), '111', ['222'], 0)[0])
      .toMatchObject({ kind: 'tiktok', tiktokUrl: short });
    const shared = { ...dm(''), shares: { data: [{ link, name: 'untrusted title' }] } };
    expect(parseApiMessage(shared, '111', ['222'], 0)[0])
      .toMatchObject({ kind: 'tiktok', tiktokUrl: link });
    expect(parseApiMessage(shared, '111', ['222'], 0)[0]?.title).toBeUndefined();
    expect(parseApiMessage(shared, '999', ['222'], 0)).toEqual([]);
  });

  it.each([false, true])('prefers compatible HD and falls back when it exceeds 90 MiB (oversized=%s)', async oversized => {
    const media = 'https://v16-webapp-prime.tiktok.com/video/';
    const rendition = (name: string, width: number, height: number, bitrate: number) => ({
      CodecType: 'h264', Bitrate: bitrate,
      PlayAddr: { Width: width, Height: height, FileHash: 'd5d13faff133d4d3e7baf86a294f9a7e', UrlList: [media + name] },
    });
    const itemStruct = { id: '7361299999999999999', desc: 'Original', video: { bitrateInfo: [
      rendition('720p.mp4', 720, 1280, 4_000_000),
      rendition('1080p-smaller.mp4', 1080, 1920, 6_000_000),
      rendition('1440p.mp4', 1440, 2560, 16_000_000),
      rendition('1080p-best.mp4', 1080, 1920, 8_000_000),
    ] } };
    const data = { __DEFAULT_SCOPE__: { 'webapp.video-detail': { itemInfo: { itemStruct } } } };
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      if (String(input) === link) return new Response(`<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">${JSON.stringify(data)}</script>`);
      const length = oversized && String(input) === media + '1080p-best.mp4' ? 90 * 1024 ** 2 + 1 : mp4.length;
      return new Response(mp4, { headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(length) } });
    });
    const result = await new TikTokPublicPageDownloader().download({ ...source(), kind: 'tiktok', tiktokUrl: link }, bindings());
    expect(result.caption).toBe('Original');
    expect(new Uint8Array(await result.response.arrayBuffer())).toEqual(mp4);
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
      link, media + '1080p-best.mp4', ...(oversized ? [media + '1080p-smaller.mp4'] : []),
    ]);
  });

  it.each(['apify', 'public page', 'substituted video'])('checks TikTok media from the %s before publishing', async provider => {
    const creates = socialMock(false, 'Hello  #test');
    const buffer = vi.mocked(globalThis.fetch).getMockImplementation()!;
    const requests: string[] = [];
    const useApify = provider !== 'public page';
    const live = { ...bindings(), DOWNLOADER_PROVIDER: 'apify' as const, DOWNLOADER_API_KEY: 'test-apify-token' };
    const cdnVideo = 'https://v16-webapp-prime.tiktok.com/video/sample.mp4';
    const actorVideo = 'https://api.apify.com/v2/key-value-stores/store123/records/video-creator-20261112-7361299999999999999.mp4?signature=sample';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      requests.push(url);
      const guard = apifyGuardResponse(input); if (guard) return guard;
      if (url.includes('/actors/crawl_craft~tiktok-video-scraper/runs?')) {
        expect(new URL(url).searchParams.get('maxTotalChargeUsd')).toBe('0.0073');
        expect(JSON.parse(String(init?.body))).toMatchObject({ urls: [link], shouldDownloadVideos: true, scrapeRelatedVideos: false });
        return Response.json({ data: { id: 'run123', defaultDatasetId: 'data123' } });
      }
      if (url.endsWith('/actor-runs/run123')) return Response.json({ data: { id: 'run123', defaultDatasetId: 'data123', defaultKeyValueStoreId: 'store123', status: 'SUCCEEDED' } });
      if (url.includes('/datasets/data123/items?')) return Response.json([{ id: '7361299999999999999', webVideoUrl: link, downloads: { video: actorVideo } }]);
      if (url === short) return Response.redirect(link);
      if (url === link) {
        const itemStruct = { id: '7361299999999999999', desc: 'Hello @person #test', video: { bitrateInfo: [
          { CodecType: 'h265_hvc1', PlayAddr: { UrlList: ['https://v16-webapp-prime.tiktok.com/video/hevc.mp4'] } },
          { CodecType: 'h264', PlayAddr: { UrlList: [cdnVideo], FileHash: 'd5d13faff133d4d3e7baf86a294f9a7e' } },
        ] } };
        const data = { __DEFAULT_SCOPE__: { 'webapp.video-detail': { itemInfo: { itemStruct } } } };
        const response = new Response(`<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify(data)}</script>`);
        Object.defineProperty(response, 'url', { value: link });
        return response;
      }
      if (url === cdnVideo && useApify) return new Response(null, { status: 403 });
      if (url === cdnVideo || url === actorVideo) {
        expect(new Headers(init?.headers).has('Authorization')).toBe(false);
        const bytes = mp4.slice();
        if (provider === 'substituted video') bytes[bytes.length - 1] = 0;
        return new Response(bytes, { headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(bytes.length) } });
      }
      return buffer(input, init);
    });
    const parsed = parseApiMessage(dm(short), '111', ['222'], 0);
    expect(parsed).toHaveLength(1);
    const id1 = await enqueue(bindings(), parsed[0]!);
    const id2 = await enqueue(bindings(), { ...parsed[0]!, senderId: '777', messageId: 'second-dm' });
    expect(id1).toBe(id2);
    await processJob(live, id1);
    if (useApify) {
      expect(creates).toEqual([]);
      await env.DB.prepare('UPDATE jobs SET next_run_at=0 WHERE id=?').bind(id1).run();
      await processJob(live, id1);
    }
    expect(creates.sort()).toEqual(provider === 'substituted video' ? [] : ['ig', 'tt']);
    expect(requests.filter(url => url.includes('/actors/crawl_craft~tiktok-video-scraper/runs?'))).toHaveLength(useApify ? 1 : 0);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM jobs').first('n')).toBe(1);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM deliveries').first('n')).toBe(provider === 'substituted video' ? 0 : 2);
  });

});
