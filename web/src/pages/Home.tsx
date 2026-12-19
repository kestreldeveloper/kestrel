import { Link } from 'react-router-dom';
import { ProductList, useCatalog } from '../components/ProductList';
import { Section } from '../components/ui';
import { describeFee } from '../lib/money';

const honest = [
  "Cards are issued by the Provider's sponsoring bank under Visa/Mastercard rules; Kestrel is a reseller/orchestrator. Card terms (limits, expiry, regions, prohibited uses such as ATM, cash, subscriptions or money transfer where the program says so) are the Provider's and are shown before payment.",
  '"No ID verification" is true within the Provider\'s prepaid program limits; the network requires a cardholder name; higher limits or metal cards go through the Provider\'s onboarding.',
  'Payments settle on Robinhood Chain and are final; refunds are issued in USDG on Robinhood Chain, to the paying wallet, only for unfulfilled orders.',
  'Cross-chain payments are bridged by Relay; its fee is shown before signing, and a failed bridge is refunded by Relay to the paying wallet.',
  "Not a bank, not a wallet, not a money transmitter: Kestrel does not hold balances. The buyer's own wallet pays the Provider's invoice directly.",
  'Robinhood Chain is a young L2 run by a single sequencer; if it stalls, checkouts pause and nothing is charged.',
  "Anonymous-prepaid rules are tightening (EU AMLR from 2027); Kestrel's region matrix follows the Provider and can shrink.",
];

export function Home() {
  const catalog = useCatalog();
  const kestrelBps = catalog.state === 'ready' ? catalog.data.kestrelFeeBps : undefined;
  const sources = catalog.state === 'ready' ? (catalog.data.topupSources ?? []) : [];
  return (
    <>
      <section className="hero">
        <div className="hero-copy">
          <h1>Instant prepaid Visa®/Mastercard® cards, paid in crypto on Robinhood Chain.</h1>
          <p className="lead">Built for businesses that pay people.</p>
          <p>
            Buy prepaid cards with USDG or ETH on Robinhood Chain and deliver them to anyone's email in
            seconds. Cardholders add the card to Apple Pay / Google Pay and spend anywhere the network is
            accepted. No bank account, no ID verification for standard cards, no card program of your own to
            build.
          </p>
          <div className="actions">
            <Link to="/checkout" className="btn">
              Buy a card
            </Link>
            <Link to="/order" className="btn btn-quiet">
              Look up an order
            </Link>
          </div>
        </div>
        <div className="hero-card" aria-hidden="true">
          <div className="card-face">
            <span className="card-mark">KESTREL</span>
            <span className="card-chip" />
            <span className="card-meta">VIRTUAL PREPAID</span>
            <span className="card-num mono">•••• •••• •••• ••••</span>
            <span className="card-net">VISA / MASTERCARD</span>
          </div>
          <p className="small muted card-note">Card credentials arrive by email from the Provider.</p>
        </div>
      </section>

      <Section
        id="cards"
        title="Cards on offer"
        intro={
          <p>
            Network, region, limits and expiry come from the Provider's catalogue. Card terms are the
            Provider's and are shown before payment.
          </p>
        }
      >
        <ProductList catalog={catalog} />
      </Section>

      <Section id="how" title="How it works">
        <ol className="steps">
          <li>
            <h3>Pick a card</h3>
            <p>
              Pick network (Visa/Mastercard as offered by the Provider), region and amount, and the
              recipient's email.
            </p>
          </li>
          <li>
            <h3>Check every fee</h3>
            <p>
              Card amount, Provider fee, bridge fee and Kestrel fee are shown before you sign. The price is
              locked for 15 minutes.
            </p>
          </li>
          <li>
            <h3>Sign once on Robinhood Chain</h3>
            <p>
              Pay with USDG or ETH. That one signature pays the Provider's invoice directly (bridged by Relay
              into the currency the Provider invoices in) and pays Kestrel's fee. Kestrel does not collect the
              money first and pay the Provider later.
            </p>
          </li>
          <li>
            <h3>Card by email</h3>
            <p>Card credentials arrive by email from the Provider. Add the card to Apple Pay and spend.</p>
          </li>
        </ol>
        {sources.length > 0 && (
          <p className="muted after-list">
            Funds on another chain? Bridge {sources.map((s) => `${s.symbol} on ${s.name}`).join(', ')} into
            USDG in your own wallet on Robinhood Chain first, through Relay, from the checkout page.
          </p>
        )}
      </Section>

      <Section
        id="fees"
        title="Fees, shown plainly"
        intro={<p>Every fee is shown before the buyer signs. Nothing is added afterwards.</p>}
      >
        <dl className="facts">
          <div>
            <dt>Card amount</dt>
            <dd>The value loaded on the card, in USD.</dd>
          </div>
          <div>
            <dt>Provider fee</dt>
            <dd>The card issuer's fee, listed per card in the catalogue above.</dd>
          </div>
          <div>
            <dt>Bridge fee</dt>
            <dd>Relay's fee to route your payment into the currency the Provider invoices in.</dd>
          </div>
          <div>
            <dt>Kestrel fee</dt>
            <dd>
              {kestrelBps !== undefined ? `${describeFee(kestrelBps, '0')} of the card amount, ` : ''}paid
              inside the same checkout.
            </dd>
          </div>
          <div>
            <dt>Gas</dt>
            <dd>Wallet buyers pay their own ETH gas on Robinhood Chain.</dd>
          </div>
        </dl>
        <p className="muted">
          Amounts come from the Provider invoice and the built payment, never an estimate. USDG is priced at 1
          USD. When you pay with ETH, the ETH amount is locked for 15 minutes and the USD figure next to it is
          an estimate.
        </p>
      </Section>

      <Section
        id="checks"
        title="What this site checks before you sign"
        intro={
          <p>
            The site decodes the payment it is about to ask you to sign, and refuses to prompt if it does not
            match.
          </p>
        }
      >
        <ul className="plain">
          <li>Every call goes to USDG, the Relay depository or the Kestrel fee Safe.</li>
          <li>USDG is approved only to the Relay depository, and never above the deposit.</li>
          <li>The deposit is made for your own wallet.</li>
          <li>What leaves your wallet is no more than the total shown.</li>
        </ul>
      </Section>

      <Section id="honest" title="Honest lines">
        <ul className="plain honest">
          {honest.map((l) => (
            <li key={l.slice(0, 24)}>{l}</li>
          ))}
        </ul>
      </Section>
    </>
  );
}
