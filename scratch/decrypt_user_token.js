const crypto = require('crypto');

const SECRET = "JupiterBaniaSecure472Key";
const ENCRYPTION_KEY = crypto.createHash('sha256').update(SECRET).digest(); // Exactly 32 bytes key
const IV_LENGTH = 16;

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

const token = "8b3a466e775b4c53ab74de6082d95348:542ab497763c7514b7822c0c31193b3cd076600979932f925c35e2a179c303ff8d5103ba67bb592e3a21d9a9c739b121e3e51812ebc9d754954bc105a4a3939d62ae7d9f3f5d49e649d5b50b6b1c97c21180fcdb38d1c3cab0942044bd4292d8c19ff175bae248574c3dae91451520b412f8e2597d7a6cef6d724ca536ac6cb0";

try {
  const result = decryptStreamToken(token);
  console.log("SUCCESS! Decrypted payload:", result);
} catch (err) {
  console.error("FAILED to decrypt:", err.message);
}
