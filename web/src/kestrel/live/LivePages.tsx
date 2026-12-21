import { Footer, SiteNav } from "../components.jsx";
import { CardLink } from "./CardLink";
import { Checkout } from "./Checkout";
import { Contracts } from "./Contracts";
import { Order, OrderLookup } from "./Order";
import { WalletProviders } from "./Providers";
import { Status } from "./Status";

/** /checkout, /order, /order/:id, /card, /status and /contracts, inside the site's content layout. */
export default function LivePages({ path }: { path: string }) {
  const [, page, id] = path.split("/");
  const body =
    page === "checkout" ? (
      <Checkout />
    ) : page === "order" ? (
      id ? (
        <Order />
      ) : (
        <OrderLookup />
      )
    ) : page === "card" ? (
      <CardLink />
    ) : page === "status" ? (
      <Status />
    ) : (
      <Contracts />
    );
  return (
    <WalletProviders>
      <div className="content-page">
        <div className="content-grain" />
        <SiteNav />
        <main id="main">
          <div className="live-page">{body}</div>
        </main>
        <Footer />
      </div>
    </WalletProviders>
  );
}
