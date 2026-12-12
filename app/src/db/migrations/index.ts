import type { Migration } from '../migrate';
import { migration as initial } from './0001_initial_schema';
import { migration as pdplWorkspaceDataModel } from './0002_pdpl_workspace_data_model';
import { migration as modelUsage } from './0003_model_usage';
import { migration as mailAccounts } from './0004_mail_accounts';

/**
 * L0.5 / L1.10 / L4.2 — Migration registry, ordered by version.
 * New migrations are appended here with a higher version number.
 */
export const MIGRATIONS: ReadonlyArray<Migration> = [initial, pdplWorkspaceDataModel, modelUsage, mailAccounts];
