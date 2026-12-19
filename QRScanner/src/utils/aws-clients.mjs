// utils/aws-clients.mjs
//
// ---- AWS SDK v3 WITH THE OLD CALL SHAPES ----
// QRScanner was the last function on AWS SDK v2 (end of support, and npm
// audit's moderate advisories; security review 2026-12, finding 12). These
// objects keep v2's call shapes (s3.putObject(params).promise(),
// getSignedUrlPromise, createPresignedPost with a callback, a Buffer Body,
// error.code) on top of v3 clients, so app.mjs's call sites and the tests'
// handlers didn't have to change. The tests replace these methods directly.
import {
  S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, DeleteObjectsCommand,
  HeadObjectCommand, ListObjectsV2Command, GetBucketCorsCommand, PutBucketCorsCommand
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { SESClient, SendRawEmailCommand } from '@aws-sdk/client-ses';

const s3Client = new S3Client({ region: process.env.AWS_REGION });
const sesClient = new SESClient({ region: process.env.AWS_REGION });

// v2 errors carried .code ('NoSuchKey', 'NotFound'); v3 uses .name.
function withV2Code(error) {
  if (error && error.code === undefined && error.name) error.code = error.name;
  if (error && error.statusCode === undefined && error.$metadata?.httpStatusCode) error.statusCode = error.$metadata.httpStatusCode;
  return error;
}
function call(client, command) {
  return { promise: () => client.send(command).catch((error) => { throw withV2Code(error); }) };
}

export const s3 = {
  putObject: (params) => call(s3Client, new PutObjectCommand(params)),
  deleteObject: (params) => call(s3Client, new DeleteObjectCommand(params)),
  deleteObjects: (params) => call(s3Client, new DeleteObjectsCommand(params)),
  headObject: (params) => call(s3Client, new HeadObjectCommand(params)),
  listObjectsV2: (params) => call(s3Client, new ListObjectsV2Command(params)),
  getBucketCors: (params) => call(s3Client, new GetBucketCorsCommand(params)),
  putBucketCors: (params) => call(s3Client, new PutBucketCorsCommand(params)),
  // v2 handed back the whole object as a Buffer; v3 streams it
  getObject: (params) => ({
    promise: async () => {
      try {
        const response = await s3Client.send(new GetObjectCommand(params));
        const bytes = response.Body ? await response.Body.transformToByteArray() : new Uint8Array();
        return { ...response, Body: Buffer.from(bytes) };
      } catch (error) {
        throw withV2Code(error);
      }
    }
  }),
  // v2: getSignedUrlPromise('getObject' | 'putObject', { ...params, Expires: seconds })
  getSignedUrlPromise: (operation, { Expires, ...params }) => {
    const Command = { getObject: GetObjectCommand, putObject: PutObjectCommand }[operation];
    if (!Command) return Promise.reject(new Error(`getSignedUrlPromise: unsupported operation ${operation}`));
    // v2 signed an upload's Content-Type, so the browser must send that same
    // type (the poster upload's image-only rule relies on it); v3 needs asking.
    const signableHeaders = operation === 'putObject' && params.ContentType ? new Set(['content-type']) : undefined;
    return getSignedUrl(s3Client, new Command(params), { expiresIn: Expires || 900, signableHeaders });
  },
  // v2: createPresignedPost({ Bucket, Fields: { key, ... }, Conditions, Expires }, callback)
  createPresignedPost: ({ Bucket, Fields = {}, Conditions, Expires }, callback) => {
    const { key, ...fields } = Fields;
    createPresignedPost(s3Client, { Bucket, Key: key, Fields: fields, Conditions, Expires: Expires || 3600 })
      .then((data) => callback(null, data), (error) => callback(withV2Code(error)));
  }
};

export const ses = {
  sendRawEmail: (params) => call(sesClient, new SendRawEmailCommand(params))
};
// ---- END AWS SDK v3 WITH THE OLD CALL SHAPES ----
