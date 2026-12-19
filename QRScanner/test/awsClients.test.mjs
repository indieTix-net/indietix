import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mockClient } from 'aws-sdk-client-mock';
import { S3Client, GetObjectCommand, PutObjectCommand, DeleteObjectsCommand } from '@aws-sdk/client-s3';
import { SESClient, SendRawEmailCommand } from '@aws-sdk/client-ses';

// utils/aws-clients.mjs: AWS SDK v3 underneath, v2's call shapes on top
// (security review 2026-12, finding 12).

process.env.AWS_REGION = process.env.AWS_REGION || 'us-east-2';
process.env.AWS_ACCESS_KEY_ID = 'AKIATESTTESTTESTTEST';
process.env.AWS_SECRET_ACCESS_KEY = 'test-secret-key-test-secret-key-0000';

const s3Mock = mockClient(S3Client);
const sesMock = mockClient(SESClient);
let s3, ses;
before(async () => { ({ s3, ses } = await import('../src/utils/aws-clients.mjs')); });
beforeEach(() => { s3Mock.reset(); sesMock.reset(); });

test('getObject hands back the whole object as a Buffer, like v2', async () => {
  s3Mock.on(GetObjectCommand).resolves({ ContentType: 'application/json', Body: { transformToByteArray: async () => new TextEncoder().encode('{"a":1}') } });
  const object = await s3.getObject({ Bucket: 'b', Key: 'k' }).promise();
  assert.ok(Buffer.isBuffer(object.Body));
  assert.equal(object.Body.toString('utf8'), '{"a":1}');
  assert.equal(object.ContentType, 'application/json');
});

test('errors keep v2\'s .code (NoSuchKey), which callers check', async () => {
  const missing = Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
  s3Mock.on(GetObjectCommand).rejects(missing);
  await assert.rejects(s3.getObject({ Bucket: 'b', Key: 'k' }).promise(), (e) => e.code === 'NoSuchKey' && e.statusCode === 404);
});

test('putObject / deleteObjects pass their params straight through', async () => {
  s3Mock.on(PutObjectCommand).resolves({ ETag: '"x"' });
  s3Mock.on(DeleteObjectsCommand).resolves({ Deleted: [{ Key: 'a' }] });
  assert.equal((await s3.putObject({ Bucket: 'b', Key: 'k', Body: 'x', ContentType: 'text/plain' }).promise()).ETag, '"x"');
  assert.equal(s3Mock.commandCalls(PutObjectCommand)[0].args[0].input.ContentType, 'text/plain');
  await s3.deleteObjects({ Bucket: 'b', Delete: { Objects: [{ Key: 'a' }] } }).promise();
  assert.equal(s3Mock.commandCalls(DeleteObjectsCommand).length, 1);
});

test('getSignedUrlPromise signs for the asked expiry, with the content type for uploads', async () => {
  const url = new URL(await s3.getSignedUrlPromise('putObject', { Bucket: 'venue-bucket', Key: 'movie-posters/p.jpg', ContentType: 'image/jpeg', Expires: 300 }));
  assert.equal(url.searchParams.get('X-Amz-Expires'), '300');
  assert.match(url.searchParams.get('X-Amz-SignedHeaders'), /content-type/);
  assert.match(url.pathname + url.hostname, /venue-bucket/);
  const download = new URL(await s3.getSignedUrlPromise('getObject', { Bucket: 'b', Key: 'k', Expires: 60, ResponseContentDisposition: 'attachment; filename="t.pdf"' }));
  assert.equal(download.searchParams.get('response-content-disposition'), 'attachment; filename="t.pdf"');
  await assert.rejects(s3.getSignedUrlPromise('deleteObject', { Bucket: 'b', Key: 'k' }));
});

test('createPresignedPost keeps v2\'s callback and Fields.key', async () => {
  const data = await new Promise((resolve, reject) => s3.createPresignedPost({
    Bucket: 'venue-bucket', Fields: { key: 'movie-posters/v.mp4', 'Content-Type': 'video/mp4' },
    Conditions: [['content-length-range', 1, 1000]], Expires: 900
  }, (error, result) => (error ? reject(error) : resolve(result))));
  assert.match(data.url, /venue-bucket/);
  assert.equal(data.fields.key, 'movie-posters/v.mp4');
  assert.equal(data.fields['Content-Type'], 'video/mp4');
  assert.ok(data.fields.Policy);
});

test('ses.sendRawEmail sends the raw message', async () => {
  sesMock.on(SendRawEmailCommand).resolves({ MessageId: 'm-1' });
  const result = await ses.sendRawEmail({ RawMessage: { Data: Buffer.from('From: a@example.com\r\n\r\nhi') } }).promise();
  assert.equal(result.MessageId, 'm-1');
  assert.equal(sesMock.commandCalls(SendRawEmailCommand).length, 1);
});
