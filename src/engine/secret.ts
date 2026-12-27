// Mots de passe « secret » (enable secret, username … secret).
// L'empreinte a l'allure du type 5 d'IOS ($1$sel$…), mais ce n'est pas un vrai MD5-crypt :
// elle sert seulement à ne pas afficher le mot de passe en clair.

const ALPHA = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

function digest(text: string, len: number): string {
  let out = '';
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let round = 0; out.length < len; round++) {
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i) + round * 31;
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (c + h1), 0x5bd1e995) >>> 0;
    }
    for (let k = 0; k < 5 && out.length < len; k++) {
      out += ALPHA[(h1 >>> (k * 6)) & 63]!;
      if (out.length < len) out += ALPHA[(h2 >>> (k * 6)) & 63]!;
    }
  }
  return out;
}

export function hashSecret(password: string, salt?: string): string {
  const s = salt ?? Array.from({ length: 4 }, () => ALPHA[Math.floor(Math.random() * 64)]!).join('');
  return `$1$${s}$${digest(`${s}$${password}`, 22)}`;
}

export function checkSecret(password: string, hash: string): boolean {
  const m = /^\$1\$([^$]{1,8})\$/.exec(hash);
  return !!m && hashSecret(password, m[1]) === hash;
}

/** Empreinte tapée à la main (enable secret 5 $1$…) : format accepté ? */
export function isSecretHash(t: string): boolean {
  return /^\$1\$[^$]{1,8}\$[./0-9A-Za-z]{22}$/.test(t);
}
