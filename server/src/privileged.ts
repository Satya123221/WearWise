// WearWise privileged host functions — the ONLY server code that runs
// outside the action sandbox, on the host, with access to the server
// process's environment. Actions reach these through
// ctx.executePrivileged after declaring the contracts they use.
//
// Today there is exactly one job here: secrets encryption at rest
// (audit M2). The three provider secrets in app_settings (Gemini
// key, Google OAuth client secret, Resend key) are stored as
// AES-256-GCM ciphertext under a key derived from the
// VESH_SETTINGS_KEY environment variable. The env key never leaves
// this host process: actions hand plaintext in and get ciphertext
// out (and vice versa), so the key material is never in the action
// worker, the database, the client bundle or any action response.
//
// Stored format: "enc:v1:<base64 iv>:<base64 ciphertext+tag>" —
// the same self-describing shape the password hashes use, so a
// future format can version alongside. When VESH_SETTINGS_KEY is
// not set, encryptSecret returns the plaintext unchanged (the
// pre-M2 behaviour) and secretsStatus reports available:false —
// the settings GETs surface that honestly in Profile instead of
// pretending the secrets are encrypted.
//
// VESH_SETTINGS_KEY must be a LONG RANDOM string — at least 32
// bytes of entropy (e.g. `openssl rand -hex 32`). It is hashed
// with SHA-256 to make the AES-256 key, so a short or guessable
// value weakens every stored secret at once; never reuse a
// password or a short phrase.
//
// Key rotation: set the new value as VESH_SETTINGS_KEY and keep
// the old value as VESH_SETTINGS_KEY_PREVIOUS for one rotation.
// decryptSecret tries the current key first, then the previous
// one, so ciphertext written under the old key still decrypts
// after the switch; every read re-stores the plaintext it
// recovered encrypted under the NEW key (the action layer's
// migration-on-read), and re-saving a secret re-encrypts it
// under the new key too. Once every secret has been re-read or
// re-saved under the new key, remove VESH_SETTINGS_KEY_PREVIOUS.
// The "v1" marker stays meaningful: a future format change bumps
// it and decrypt keeps the old branch alongside the new one.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
// Standalone: the contract helpers live in the local runtime
// (./runtime.ts), not in the Muse hosting SDK — this server IS the
// privileged host process, so the handlers run in-process with
// access to the server's own environment.
import { definePrivilegedContracts, definePrivilegedHandlers, z } from "./runtime";

export const SecretContracts = definePrivilegedContracts({
  secretsStatus: {
    request: z.object({}),
    response: z.object({ available: z.boolean() }),
  },
  encryptSecret: {
    request: z.object({ plaintext: z.string().min(1).max(4000) }),
    response: z.object({ stored: z.string(), encrypted: z.boolean() }),
  },
  decryptSecret: {
    request: z.object({ stored: z.string().min(1).max(4000) }),
    /* rotated:true when the value decrypted under the PREVIOUS key
       (VESH_SETTINGS_KEY_PREVIOUS) rather than the current one —
       the caller re-encrypts it under the current key so a
       rotation finishes itself on read. */
    response: z.object({ plaintext: z.string().nullable(), rotated: z.boolean() }),
  },
});

const ENC_PREFIX = "enc:v1:";

/* The encryption-key material from the server environment, or null
   when it isn't configured. Read fresh on every call — the host
   process's env is fixed at launch, so this is stable in practice,
   and never caching it keeps the semantics obvious. The first
   entry is the CURRENT key (used for encryption); a second entry,
   from VESH_SETTINGS_KEY_PREVIOUS, is the key being rotated away
   from — still accepted for decryption until the rotation is
   finished (see the header note). */
function keyMaterials(): string[] {
  const out: string[] = [];
  const current = process.env.VESH_SETTINGS_KEY?.trim();
  if (current) out.push(current);
  const previous = process.env.VESH_SETTINGS_KEY_PREVIOUS?.trim();
  if (previous && previous !== current) out.push(previous);
  return out;
}

function keyMaterial(): string | null {
  return keyMaterials()[0] ?? null;
}

/* The AES-256 key: SHA-256 of the env material, so any passphrase
   length works and nothing about the stored format depends on the
   passphrase's own length. */
function aesKey(material: string): Buffer {
  return createHash("sha256").update(material, "utf8").digest();
}

export const SecretHandlers = definePrivilegedHandlers(SecretContracts, {
  secretsStatus: () => ({ available: keyMaterial() !== null }),

  encryptSecret: ({ plaintext }) => {
    const material = keyMaterial();
    if (!material) return { stored: plaintext, encrypted: false };
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", aesKey(material), iv);
    const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const stored = `${ENC_PREFIX}${iv.toString("base64")}:${Buffer.concat([body, cipher.getAuthTag()]).toString("base64")}`;
    return { stored, encrypted: true };
  },

  decryptSecret: ({ stored }) => {
    const materials = keyMaterials();
    if (materials.length === 0 || !stored.startsWith(ENC_PREFIX)) return { plaintext: null, rotated: false };
    const body = stored.slice(ENC_PREFIX.length);
    const sep = body.indexOf(":");
    if (sep <= 0) return { plaintext: null, rotated: false };
    /* Rotation: try the current key first, then the previous key,
       so ciphertext written under the old key still decrypts
       after the switch. A value that decrypts under neither key
       (wrong/rotated env key, corrupt row) reads as "not
       configured" rather than crashing the caller — the owner
       re-saves the secret to fix it. A value recovered under the
       previous key reports rotated:true so the caller can
       re-encrypt it under the current key on the spot. */
    for (let i = 0; i < materials.length; i++) {
      const material = materials[i];
      if (!material) continue;
      try {
        const iv = Buffer.from(body.slice(0, sep), "base64");
        const data = Buffer.from(body.slice(sep + 1), "base64");
        if (iv.length !== 12 || data.length <= 16) continue;
        const decipher = createDecipheriv("aes-256-gcm", aesKey(material), iv);
        decipher.setAuthTag(data.subarray(data.length - 16));
        const plain = Buffer.concat([
          decipher.update(data.subarray(0, data.length - 16)),
          decipher.final(),
        ]);
        return { plaintext: plain.toString("utf8"), rotated: i > 0 };
      } catch {
        continue;
      }
    }
    return { plaintext: null, rotated: false };
  },
});
