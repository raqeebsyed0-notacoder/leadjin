import type { Migration } from '../migrate';
import { migration as initial } from './0001_initial_schema';
import { migration as pdplWorkspaceDataModel } from './0002_pdpl_workspace_data_model';
import { migration as modelUsage } from './0003_model_usage';
import { migration as tenantJurisdiction } from './0004_tenant_jurisdiction';
import { migration as retentionAudit } from './0005_retention_audit';
import { migration as bootRequiredColumns } from './0006_boot_required_columns';
import { migration as leadsTenantNotNull } from './0007_leads_tenant_not_null';
import { migration as p1TenancyAuth } from './0008_p1_tenancy_auth';

/**
 * L0.5 / L1.10 / L1.11 / L2.5 — Migration registry, ordered by version.
 * New migrations are appended here with a higher version number.
 */
export const MIGRATIONS: ReadonlyArray<Migration> = [
  initial,
  pdplWorkspaceDataModel,
  modelUsage,
  tenantJurisdiction,
  retentionAudit,
  bootRequiredColumns,
  leadsTenantNotNull,
  p1TenancyAuth,
];
