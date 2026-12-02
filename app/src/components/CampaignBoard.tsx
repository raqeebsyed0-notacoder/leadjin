/**
 * CampaignBoard — the launcher for the CRM workspace.
 *
 * The surface itself (board, table, record panel, command palette, live-hunt
 * dock) lives in src/crm/. This file keeps the original export name and the
 * floating launcher so App.tsx mounts exactly one CRM entry point.
 */
import React, { useState } from 'react';
import { Target } from 'lucide-react';
import { CrmWorkspace } from '../crm/CrmWorkspace';

export interface CampaignBoardProps {
  authToken: string;
}

export const CampaignBoard: React.FC<CampaignBoardProps> = ({ authToken }) => {
  const [open, setOpen] = useState(false);

  if (open) {
    return <CrmWorkspace authToken={authToken} onClose={() => setOpen(false)} />;
  }

  return (
    <button
      type="button"
      onClick={() => setOpen(true)}
      aria-label="Open the CRM workspace"
      className="fixed bottom-4 start-4 z-40 inline-flex items-center gap-2 rounded-full border border-app-border/60 glass px-4 py-2.5 type-caption font-semibold text-app-text shadow-lg transition-all hover:border-app-accent/50 md:[inset-inline-start:17rem]"
    >
      <Target size={15} aria-hidden="true" className="text-app-accent" />
      <span>CRM</span>
    </button>
  );
};
