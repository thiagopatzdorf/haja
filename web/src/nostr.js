// Entry for the browser bundle (npm run build -> web/vendor/nostr.js).
export { generateSecretKey, getPublicKey, finalizeEvent } from 'nostr-tools/pure'
export { nsecEncode } from 'nostr-tools/nip19'
export { connect } from '../../lib/client.js'
export { npubEncode, openWrap, parsePubkey, parseSecret, readInbox, sendText } from '../../lib/messages.js'
// QR code of "My link" (adding someone in person). MIT, bundled, no network.
export { default as qrcode } from 'qrcode-generator'
