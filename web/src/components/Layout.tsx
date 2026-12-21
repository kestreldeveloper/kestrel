import { NavLink, Outlet } from 'react-router-dom';
import { useOnline } from '../lib/useApi';
import { WalletButton } from './WalletButton';

const nav = [
  { to: '/checkout', label: 'Buy a card' },
  { to: '/bulk', label: 'Bulk order' },
  { to: '/order', label: 'Orders' },
  { to: '/status', label: 'Status' },
  { to: '/contracts', label: 'Contracts' },
  { to: '/docs', label: 'API' },
];

export function Layout() {
  const online = useOnline();
  return (
    <div className="shell">
      <a className="skip" href="#main">
        Skip to content
      </a>
      <header className="header">
        <div className="wrap header-row">
          <NavLink to="/" className="wordmark" aria-label="Kestrel home">
            KESTREL
          </NavLink>
          <nav className="nav" aria-label="Main">
            {nav.map((n) => (
              <NavLink key={n.to} to={n.to} className={({ isActive }) => (isActive ? 'active' : undefined)}>
                {n.label}
              </NavLink>
            ))}
          </nav>
          <WalletButton />
        </div>
      </header>
      {!online && (
        <div className="offline" role="status">
          You are offline. Nothing can be quoted or paid until the connection is back.
        </div>
      )}
      <main id="main" className="wrap main">
        <Outlet />
      </main>
      <footer className="footer">
        <div className="wrap footer-grid">
          <div>
            <p className="wordmark small-mark">KESTREL</p>
            <p className="small muted">
              Instant prepaid Visa®/Mastercard® cards, paid in crypto on Robinhood Chain (chain id 4663).
              Built for businesses that pay people.
            </p>
          </div>
          <p className="small muted">
            Not a bank, not a wallet, not a money transmitter: Kestrel does not hold balances. The buyer's own
            wallet pays the Provider's invoice directly.
          </p>
          <ul className="footer-links">
            <li>
              <NavLink to="/order">Order lookup</NavLink>
            </li>
            <li>
              <NavLink to="/status">Status</NavLink>
            </li>
            <li>
              <NavLink to="/contracts">Contracts</NavLink>
            </li>
            <li>
              <NavLink to="/docs">API</NavLink>
            </li>
          </ul>
        </div>
      </footer>
    </div>
  );
}
