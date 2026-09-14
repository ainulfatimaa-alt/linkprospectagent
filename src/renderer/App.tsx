import { HashRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AppLayout } from './components/layout/AppLayout';
import { Dashboard } from './pages/Dashboard';
import { Conversations } from './pages/linkedin/Conversations';
import { ExistingConnections } from './pages/linkedin/ExistingConnections';
import { Content } from './pages/linkedin/Content';
import { PostingCalendar } from './pages/linkedin/PostingCalendar';
import { NewCompanies } from './pages/intelligence/NewCompanies';
import { PropertyLeads } from './pages/intelligence/PropertyLeads';
import { Approvals } from './pages/Approvals';
import { PersonaPage } from './pages/Persona';
import { Activity } from './pages/Activity';
import { SettingsPage } from './pages/Settings';
import { Campaigns } from './pages/campaigns/Campaigns';
import { NewCampaign } from './pages/campaigns/NewCampaign';
import { CampaignDetail } from './pages/campaigns/CampaignDetail';

/** HashRouter works from file:// in packaged builds without server rewrites. */
export function App(): JSX.Element {
  return (
    <HashRouter>
      <Routes>
        <Route element={<AppLayout />}>
          <Route path="/" element={<Dashboard />} />
          <Route path="/campaigns" element={<Campaigns />} />
          <Route path="/campaigns/new" element={<NewCampaign />} />
          <Route path="/campaigns/:id" element={<CampaignDetail />} />
          <Route path="/linkedin/conversations" element={<Conversations />} />
          <Route path="/linkedin/connections" element={<ExistingConnections />} />
          <Route path="/linkedin/content" element={<Content />} />
          <Route path="/linkedin/posting-calendar" element={<PostingCalendar />} />
          <Route path="/intelligence/new-companies" element={<NewCompanies />} />
          <Route path="/intelligence/property-leads" element={<PropertyLeads />} />
          <Route path="/approvals" element={<Approvals />} />
          <Route path="/persona" element={<PersonaPage />} />
          <Route path="/activity" element={<Activity />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </HashRouter>
  );
}
