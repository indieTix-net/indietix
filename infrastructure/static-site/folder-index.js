// CloudFront Function (viewer-request, cloudfront-js-2.0) for the static
// site's default cache behavior. S3 behind CloudFront has no folder index:
// /help/ asks S3 for an object named "help/", which doesn't exist, so the
// reader got 403 even though /help/index.html is there. An address ending
// in / gets index.html, and /help gets sent to /help/ so the guide's
// relative links work. The site root is left to the distribution's
// DefaultRootObject. The same code is inline in template.yaml
// (StaticSiteFolderIndex); QRScanner/test/folderIndexFunction.test.mjs
// keeps the two the same.
function handler(event) {
  var request = event.request;
  var uri = request.uri;
  if (uri === '/help') {
    return { statusCode: 301, statusDescription: 'Moved Permanently', headers: { location: { value: '/help/' } } };
  }
  if (uri.length > 1 && uri.charAt(uri.length - 1) === '/') request.uri = uri + 'index.html';
  return request;
}
