export interface NavItem {
  label: string;
  path: string;
  /** Module implemented in Phase 1? Used to badge placeholders. */
  implemented: boolean;
}

export interface NavSection {
  title?: string;
  items: NavItem[];
}

export const NAV_SECTIONS: NavSection[] = [
  {
    items: [
      { label: 'Dashboard', path: '/', implemented: true },
      { label: 'AI Lead Research', path: '/research', implemented: true },
      { label: 'Real Estate Leads', path: '/leads/real-estate', implemented: true },
      { label: 'New Business Leads', path: '/leads/new-business', implemented: true },
      { label: 'Excel Reports', path: '/reports', implemented: true }
    ]
  },
  {
    title: 'LinkedIn',
    items: [
      { label: 'LinkedIn Campaigns', path: '/campaigns', implemented: true },
      { label: 'Conversations', path: '/linkedin/conversations', implemented: true },
      { label: 'Approvals', path: '/approvals', implemented: true },
      { label: 'Meetings', path: '/meetings', implemented: true },
      { label: 'Existing Connections', path: '/linkedin/connections', implemented: true }
    ]
  },
  {
    items: [{ label: 'Settings', path: '/settings', implemented: true }]
  },
  {
    title: 'Advanced',
    items: [
      { label: 'Facebook Groups', path: '/intelligence/facebook', implemented: true },
      { label: 'Instagram', path: '/intelligence/instagram', implemented: true },
      { label: 'Reddit', path: '/intelligence/reddit', implemented: true },
      { label: 'Sources & Runs', path: '/intelligence/discovery', implemented: true },
      { label: 'Persona', path: '/persona', implemented: true },
      { label: 'Activity', path: '/activity', implemented: true }
    ]
  }
];
