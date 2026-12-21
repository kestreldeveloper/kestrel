import { Link, Route, Routes } from 'react-router-dom';
import { Layout } from './components/Layout';
import { Bulk } from './pages/Bulk';
import { Checkout } from './pages/Checkout';
import { Contracts } from './pages/Contracts';
import { Docs } from './pages/Docs';
import { Home } from './pages/Home';
import { Order, OrderLookup } from './pages/Order';
import { Status } from './pages/Status';

function NotFound() {
  return (
    <div className="page narrow">
      <h1>Page not found</h1>
      <p>
        <Link to="/">Back to the storefront</Link>
      </p>
    </div>
  );
}

export function App() {
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Home />} />
        <Route path="checkout" element={<Checkout />} />
        <Route path="bulk" element={<Bulk />} />
        <Route path="order" element={<OrderLookup />} />
        <Route path="order/:id" element={<Order />} />
        <Route path="status" element={<Status />} />
        <Route path="contracts" element={<Contracts />} />
        <Route path="docs" element={<Docs />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
