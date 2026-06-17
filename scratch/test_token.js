const crypto = require('crypto');

const SECRET = 'JupiterBaniaSecure472Key';
const ENCRYPTION_KEY = crypto.createHash('sha256').update(SECRET).digest(); // Exactly 32 bytes key
const IV_LENGTH = 16; // 16 bytes IV

function encryptStreamToken(payload) {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv('aes-256-cbc', ENCRYPTION_KEY, iv);
  let encrypted = cipher.update(payload, 'utf8');
  encrypted = Buffer.concat([encrypted, cipher.final()]);
  return iv.toString('hex') + ':' + encrypted.toString('hex');
}

function decryptStreamToken(token) {
  const parts = token.split(':');
  if (parts.length !== 2) throw new Error("Invalid token format");
  const iv = Buffer.from(parts[0], 'hex');
  const encryptedText = Buffer.from(parts[1], 'hex');
  const decipher = crypto.createDecipheriv('aes-256-cbc', ENCRYPTION_KEY, iv);
  let decrypted = decipher.update(encryptedText);
  decrypted = Buffer.concat([decrypted, decipher.final()]);
  return decrypted.toString('utf8');
}

// Test encrypt/decrypt
const testToken = decodeURIComponent("35d5a278b0dbd6ac5daf8ec874469ec5%3Aba5f6c0a098f46af5c69f005095b2b39bcf4b5633590f44a9ecd7ce109d6edee4efd18fc2ca1e914df9322053ebe99df2b9f257278eeb2b2510571e26559410ca2feb6719ea150311ad4b132ca4ca537abbbb309716fa3309dd7f5723501a3910776e7ba0cf492c3a2b675964707ba9d40ff0475da818ae82a9f2a82e7dcdded");
const decrypted = decryptStreamToken(testToken);
console.log("Decrypted:", decrypted);

const parsed = JSON.parse(decrypted);
console.log("Parsed:", parsed);
