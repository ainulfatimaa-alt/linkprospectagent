import { HashRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AppLayout } from './components/layout/AppLayout';
import { Dashboard } from './pages/Dashboard';
import { Conversations } from './pages/linkedin/Conversations';
import { ExistingConnections } from './pages/linkedin/ExistingConnections';
import { NewCompanies } from './pages/intelligence/NewCompanies';
import { PropertyLeads } from './pages/intelligence/PropertyLeads';
import { Discovery } from './pages/intelligence/Discovery';
import { SocialResearch } from './pages/intelligence/SocialResearch';
import { AiResearch } from './pages/intelligence/AiResearch';
import { Reports } from './pages/Reports';
import { Approvals } from './pages/Approvals';
import { PersonaPage } from './pages/Persona';
import { Activity } from './pages/Activity';
import { SettingsPage } from './pages/Settings';
import { Campaigns } from './pages/campaigns/Campaigns';
import { NewCampaign } from './pages/campaigns/NewCampaign';
import { CampaignDetail } from './pages/campaigns/CampaignDetail';
import { Meetings } from './pages/Meetings';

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
          <Route path="/leads/real-estate" element={<PropertyLeads />} />
          <Route path="/leads/new-business" element={<NewCompanies />} />
          <Route path="/intelligence/new-companies" element={<Navigate to="/leads/new-business" replace />} />
          <Route path="/intelligence/property-leads" element={<Navigate to="/leads/real-estate" replace />} />
          <Route path="/research" element={<AiResearch />} />
          <Route path="/intelligence/discovery" element={<Discovery />} />
          <Route path="/intelligence/facebook" element={<SocialResearch key="facebook" platform="facebook" />} />
          <Route path="/intelligence/instagram" element={<SocialResearch key="instagram" platform="instagram" />} />
          <Route path="/intelligence/reddit" element={<SocialResearch key="reddit" platform="reddit" />} />
          <Route path="/reports" element={<Reports />} />
          <Route path="/approvals" element={<Approvals />} />
          <Route path="/meetings" element={<Meetings />} />
          <Route path="/persona" element={<PersonaPage />} />
          <Route path="/activity" element={<Activity />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </HashRouter>
  );
}
