import { NavLink } from 'react-router-dom';
import { APP_NAME, APP_PHASE, APP_VERSION } from '../../../shared/constants/app';
import { NAV_SECTIONS } from '../../../shared/constants/navigation';

export function Sidebar(): JSX.Element {
  return (
    <aside className="sidebar">
      <div className="sidebar-brand">
        <div className="title">{APP_NAME}</div>
        <div className="subtitle">
          {APP_PHASE} &middot; v{APP_VERSION}
        </div>
      </div>
      <nav className="sidebar-nav">
        {NAV_SECTIONS.map((section, i) => (
          <div className="nav-section" key={section.title ?? `section-${i}`}>
            {section.title && <div className="nav-section-title">{section.title}</div>}
            {section.items.map((item) => (
              <NavLink
                key={item.path}
                to={item.path}
                end={item.path === '/'}
                className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}
              >
                <span>{item.label}</span>
                {!item.implemented && <span className="soon">soon</span>}
              </NavLink>
            ))}
          </div>
        ))}
      </nav>
      <div className="sidebar-footer">Local-only desktop agent</div>
    </aside>
  );
}
