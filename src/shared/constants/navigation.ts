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
      { label: 'Campaigns', path: '/campaigns', implemented: true }
    ]
  },
  {
    title: 'LinkedIn',
    items: [
      { label: 'Conversations', path: '/linkedin/conversations', implemented: true },
      { label: 'Existing Connections', path: '/linkedin/connections', implemented: true },
      { label: 'Content', path: '/linkedin/content', implemented: false },
      { label: 'Posting Calendar', path: '/linkedin/posting-calendar', implemented: false }
    ]
  },
  {
    title: 'Intelligence',
    items: [
      { label: 'New UAE Companies', path: '/intelligence/new-companies', implemented: false },
      { label: 'Property Leads', path: '/intelligence/property-leads', implemented: false }
    ]
  },
  {
    items: [
      { label: 'Approvals', path: '/approvals', implemented: false },
      { label: 'Persona', path: '/persona', implemented: true },
      { label: 'Activity', path: '/activity', implemented: true },
      { label: 'Settings', path: '/settings', implemented: true }
    ]
  }
];
