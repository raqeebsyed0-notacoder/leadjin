import { readFileSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import { createTestUser } from './test-user';

const cachePath = resolve(__dirname, '.auth-cache.json');

function readCache(): { email: string; password: string; token: string } {
  try {
    return JSON.parse(readFileSync(cachePath, 'utf-8')) as {
      email: string;
      password: string;
      token: string;
    };
  } catch {
    throw new Error(
      `shared auth cache missing or unreadable at ${cachePath}: run the suite through the vitest ` +
        'global setup (it creates the isolated user), or call createTestUser() directly',
    );
  }
}

export function getSharedToken(): string {
  return readCache().token;
}

export function getSharedCredentials(): { email: string; password: string } {
  const { email, password } = readCache();
  return { email, password };
}

export function setSharedToken(token: string): void {
  const data = JSON.parse(readFileSync(cachePath, 'utf-8'));
  data.token = token;
  writeFileSync(cachePath, JSON.stringify(data));
}

/**
 * Register a unique user through the guarded helper and return their token.
 * Use this only in auth tests that specifically need a fresh registration.
 *
 * The helper refuses to create a user when the target is the live runtime or
 * the resolved database is the live database, so this cannot drift back to
 * registering against :3001 or a production database.
 */
export async function registerAndGetToken(): Promise<string> {
  const user = await createTestUser();
  return user.token;
}
