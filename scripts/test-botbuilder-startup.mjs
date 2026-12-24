import assert from 'node:assert/strict';
import azureFunctions from '@azure/functions';
import { ManagedIdentityTeamsBot } from '../src/bot.ts';

const { HttpRequest } = azureFunctions;
const appId = '11111111-1111-4111-8111-111111111111';
const tenantId = '22222222-2222-4222-8222-222222222222';
const noStorage = () => assert.fail('An unsigned activity must not access storage');
const bot = new ManagedIdentityTeamsBot(appId, tenantId, {
  getConversation: noStorage,
  putConversation: noStorage,
  deleteConversation: noStorage,
}, { error() {} });
const request = new HttpRequest({
  method: 'POST',
  url: 'http://localhost/api/messages',
  headers: { 'content-type': 'application/json' },
  body: { string: JSON.stringify({
    type: 'message',
    channelId: 'msteams',
    serviceUrl: 'https://smba.trafficmanager.net/teams/',
    channelData: { tenant: { id: tenantId } },
    conversation: { id: 'synthetic-conversation', conversationType: 'personal' },
    from: { id: 'synthetic-user', aadObjectId: '33333333-3333-4333-8333-333333333333' },
    recipient: { id: 'synthetic-bot' },
  }) },
});
const response = await bot.handle(request).catch(error => {
  if (error?.statusCode !== 401) throw error;
  return { status: error.statusCode };
});
assert.equal(response.status, 401, 'Real BotBuilder must reject an unsigned Teams activity');
console.log('Real BotBuilder startup and unsigned Teams request boundary passed.');
// Exercise the SDK's parser consumer using only synthetic local SSML.
const { SetSpeakMiddleware } = await import('botbuilder');
const speech = new SetSpeakMiddleware('synthetic-voice', false);
let onSend;
await speech.onTurn({
  activity: { channelId: 'emulator' },
  onSendActivities(handler) { onSend = handler; },
}, async () => {});
const nested = '<speak><voice name="already-chosen">Hello</voice></speak>';
const unwrapped = '<voice name="already-chosen">Hello</voice>';
const activities = [
  { type: 'message', speak: nested },
  { type: 'message', speak: unwrapped },
  { type: 'message', speak: 'Hello' },
];
assert.equal(await onSend(null, activities, async () => 'sent'), 'sent');
assert.equal(activities[0].speak, nested);
assert.match(activities[1].speak, /^<speak [^>]+><voice name="already-chosen">Hello<\/voice><\/speak>$/);
assert.match(activities[2].speak, /<voice name='synthetic-voice'>Hello<\/voice>/);
console.log('Real BotBuilder SSML parser compatibility passed.');
