import bcrypt from './bcrypt-random.js';

// bcrypt only incorporates the first 72 UTF-8 bytes of its input. Pre-hash account
// passwords with SHA-256 so every byte of an arbitrarily long password participates.
// The marker also records only whether the password satisfies the admin minimum,
// allowing role promotions to enforce the policy without storing plaintext or length.
const PASSWORD_HASH_PREFIX = 'webdisk-bcrypt-sha256$';
const ADMIN_MINIMUM_MARKER = '6plus';
const SHORT_PASSWORD_MARKER = 'short';
export const ADMIN_PASSWORD_MIN_LENGTH = 6;

export function isValidAdminPassword(password) {
    if (typeof password !== 'string') return false;
    let length = 0;
    for (const _ of password) {
        if (++length >= ADMIN_PASSWORD_MIN_LENGTH) return true;
    }
    return false;
}

async function digestPassword(password) {
    const bytes = new TextEncoder().encode(password);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

function parseAccountHash(storedHash) {
    if (typeof storedHash !== 'string' || !storedHash.startsWith(PASSWORD_HASH_PREFIX)) return null;
    const rest = storedHash.slice(PASSWORD_HASH_PREFIX.length);
    const separator = rest.indexOf('$');
    if (separator < 0) return { invalid: true };
    const marker = rest.slice(0, separator);
    const bcryptHash = rest.slice(separator + 1);
    if (![ADMIN_MINIMUM_MARKER, SHORT_PASSWORD_MARKER].includes(marker) || !bcryptHash) {
        return { invalid: true };
    }
    return { marker, bcryptHash };
}

export async function hashAccountPassword(password, rounds = 10) {
    if (typeof password !== 'string') throw new TypeError('Password must be a string');
    const marker = isValidAdminPassword(password) ? ADMIN_MINIMUM_MARKER : SHORT_PASSWORD_MARKER;
    const bcryptHash = bcrypt.hashSync(await digestPassword(password), rounds);
    return `${PASSWORD_HASH_PREFIX}${marker}$${bcryptHash}`;
}

export async function verifyAccountPassword(password, storedHash) {
    if (typeof password !== 'string' || typeof storedHash !== 'string') return false;
    const parsed = parseAccountHash(storedHash);
    try {
        if (parsed) return bcrypt.compareSync(await digestPassword(password), parsed.bcryptHash);
        if (storedHash.startsWith(PASSWORD_HASH_PREFIX)) return false;
        // Backward compatibility for bcrypt hashes written before the pre-hash format.
        return bcrypt.compareSync(password, storedHash);
    } catch (error) {
        return false;
    }
}

export function passwordHashMeetsAdminMinimum(storedHash) {
    const parsed = parseAccountHash(storedHash);
    if (parsed) return parsed.marker === ADMIN_MINIMUM_MARKER;
    // Legacy account creation/change routes required at least 6 characters.
    // Existing bcrypt hashes are therefore eligible for promotion by default.
    return typeof storedHash === 'string' && /^\$2[abxy]\$/.test(storedHash);
}
