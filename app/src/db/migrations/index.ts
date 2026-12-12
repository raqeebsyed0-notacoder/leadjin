import type { Migration } from '../migrate';
import { migration as initial } from './0001_initial_schema';
import { migration as pdplWorkspaceDataModel } from './0002_pdpl_workspace_data_model';

/**
 * L0.5 / L1.10 — Migration registry, ordered by version.
 * New migrations are appended here with a higher version number.
 */
export const MIGRATIONS: ReadonlyArray<Migration> = [initial, pdplWorkspaceDataModel];
