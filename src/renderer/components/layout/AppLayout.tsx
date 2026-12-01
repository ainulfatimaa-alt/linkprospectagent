import { Outlet } from 'react-router-dom';
import { Sidebar } from './Sidebar';
import { EmergencyStopBar } from './EmergencyStopBar';

export function AppLayout(): JSX.Element {
  return (
    <div className="app-shell">
      <Sidebar />
      <main className="main-content">
        <EmergencyStopBar />
        <Outlet />
      </main>
    </div>
  );
}
