import { isEmail } from 'class-validator';

// The caller supplies the addresses and plain text from the immutable job or group.
export function isValidMailSnapshot(addresses: readonly string[], subject: string, body: string): boolean {
  return addresses.length > 0 && addresses.every(address => isEmail(address))
    && new Set(addresses).size === addresses.length
    && subject.trim().length > 0 && !/[\0\r\n\u2028\u2029]/u.test(subject) && body.trim().length > 0;
}
