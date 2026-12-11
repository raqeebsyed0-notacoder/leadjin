import type { Migration } from '../migrate';
import { migration as initial } from './0001_initial_schema';

/**
 * L0.5 — Migration registry, ordered by version.
 * New migrations are appended here with a higher version number.
 */
export const MIGRATIONS: ReadonlyArray<Migration> = [initial];
