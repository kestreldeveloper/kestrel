// The words of /terms and /privacy. Every statement about data matches the code: change both together (legal.test.ts).
export const LEGAL_UPDATED = "Last updated December 24, 2026";
export const LEGAL_CONTACT = "hello@get-kestrel.com";

export const terms = {
  title: "Terms of Service",
  intro:
    "These terms cover your use of the Kestrel website, API and workspace. By placing an order or creating a workspace, you agree to them.",
  sections: [
    {
      heading: "What Kestrel does",
      body: [
        "Kestrel is software for buying and sending prepaid Visa and Mastercard cards with USDG or ETH on Robinhood Chain. In these terms, “Kestrel”, “we” and “us” mean Kestrel, the operator of this service. The servers that handle your orders and account are in Lithuania.",
        "Kestrel is not a bank and does not issue cards. Cards are issued by the card Provider’s sponsoring bank under Visa or Mastercard rules. The Provider’s card terms also apply to every card, including its limits, regions, expiry and permitted uses.",
        "Kestrel does not hold customer balances. Your wallet pays the Provider’s invoice through Relay, a separate payment service.",
      ],
    },
    {
      heading: "Who can use it",
      body: [
        "You must be at least 18 years old and able to enter into a contract. If you act for an organization, you confirm that you are allowed to act for it.",
        "You may not use Kestrel if you are the target of sanctions, or from a country where the service is blocked. We check the country of a request and screen wallet addresses against a public sanctions list, and we refuse orders that do not pass.",
      ],
    },
    {
      heading: "Orders, prices and fees",
      body: [
        "Before you pay, you see the card amount, the Provider fee, the Relay bridge fee, the Kestrel fee and the total. A quote is held for a limited time. When it ends, ask for a new one.",
        "Some cards take two payments: the first has the card issued and the second loads the balance. The page says which payment you are making and what it covers.",
        "Your wallet may also charge a network fee. That fee goes to the network, not to Kestrel.",
        "Check the recipient’s email address before you pay. The card is delivered to that address, and we may not be able to redirect it.",
      ],
    },
    {
      heading: "Payments and refunds",
      body: [
        "Blockchain payments are final and cannot be reversed by us once they are confirmed.",
        "If a payment has reached us or the Provider but the card is not issued, the order can be refunded in USDG on Robinhood Chain, to the wallet that paid. We never refund to a different address.",
        "If the bridge payment fails, Relay returns the funds to the paying wallet under its own rules.",
        "An issued card is not refunded by Kestrel. Problems with a purchase made on a card are handled under the Provider’s card terms. Nothing in this section removes a refund right that the law gives you.",
      ],
    },
    {
      heading: "Card recipients",
      body: [
        "If you send a card to someone else, you confirm that you may share their email address with us and with the Provider for that purpose.",
        "The recipient opens the card through a private link and a code sent to the same address. Whoever controls that inbox can open the card, so keep the link private.",
      ],
    },
    {
      heading: "Your wallet, workspace and API keys",
      body: [
        "You are responsible for your wallet, passkeys, team members and API keys, and for the orders made with them. Remove a member or revoke a key as soon as you no longer trust it.",
        "Kestrel will never ask for your seed phrase, a private key or a full card number.",
      ],
    },
    {
      heading: "What is not allowed",
      body: [
        "Do not use Kestrel for anything illegal, for fraud, money laundering or avoiding sanctions, to resell cards without permission, to get around limits, or to attack or overload the service.",
        "We may refuse an order, limit use or close access when we reasonably believe these terms or the law have been broken. If a refused order was already paid and no card was issued, the refund rules above apply.",
      ],
    },
    {
      heading: "Availability and changes",
      body: [
        "The service depends on other parties: the Provider, Relay, wallet makers and Robinhood Chain. Any of them can be slow, change or stop. We may pause new orders or end the service, and we will handle paid orders under the refund rules above.",
        "The test sandbox uses test money and issues no real cards.",
        "We may update these terms. The date at the top shows the latest version, and the version shown when you order applies to that order.",
      ],
    },
    {
      heading: "Responsibility",
      body: [
        "Kestrel is provided as it is, without a promise that it will always be available or free of errors.",
        "As far as the law allows, we are not responsible for indirect losses, for lost profits, or for losses caused by other parties, by your wallet or by a wrong email address. As far as the law allows, our total responsibility for an order is limited to the amount you paid for it.",
        "Nothing here limits responsibility that the law does not allow to be limited, or takes away rights you have as a consumer.",
      ],
    },
    {
      heading: "Contact",
      body: [
        "Questions about these terms or an order: write to hello@get-kestrel.com and include the order id.",
      ],
    },
  ],
};

export const privacy = {
  title: "Privacy Policy",
  intro:
    "This policy explains what Kestrel collects, why, who receives it and how long it is kept. We do not sell personal data, and this site has no advertising or analytics trackers.",
  sections: [
    {
      heading: "What we collect when you order",
      body: [
        "The recipient’s email address, the paying wallet address, the card product and amount, the transaction hashes and the order’s status.",
        "At checkout we also ask for the cardholder’s name, because the card network requires one. Our server receives it with the order request. We do not save it with the order, and we do not send it to the card Provider.",
        "From the card Provider we store the card’s id, last four digits when available, and status. We do not store full card numbers, security codes or expiry dates. When a recipient opens a card, its details pass through our server to that person’s browser and are not saved.",
      ],
    },
    {
      heading: "What we collect for a workspace",
      body: [
        "The organization’s name, its members’ labels, roles and passkey or wallet sign-in ids, its spending rules, approvals and API key names, and a record of changes. Kestrel keeps only a fingerprint of each API key, never the key itself.",
        "For a bulk order: the recipients’ emails, and any name, memo, cost center or region you put in the file. Do not put sensitive information in those fields.",
      ],
    },
    {
      heading: "Technical data",
      body: [
        "Our servers receive the IP address and basic details of each request. We use them to run and protect the service, to apply limits and to check the country. Order and sign-in records keep a scrambled form of the network address, not the address itself. Server logs can contain the full address.",
        "The country check uses a database on our own server: IP geolocation by DB-IP (db-ip.com).",
      ],
    },
    {
      heading: "Why we use it",
      body: [
        "To issue and deliver cards, handle refunds and support, prevent fraud and abuse, meet legal duties such as sanctions checks, and keep the service secure. Where the law asks for a legal basis, these are performing our contract with you, our legitimate interest in a safe service, and our legal obligations.",
      ],
    },
    {
      heading: "Who receives it",
      body: [
        "The card Provider receives the recipient’s email address and the order details, because it issues the card. It handles them under its own privacy policy.",
        "Relay receives the payment details and wallet address. Our email service receives the recipient’s address to deliver the card link and codes. Our hosting companies run the website and servers. Your wallet app follows its own policy.",
        "Your browser also contacts public blockchain servers directly, to read balances and follow payments: rpc.mainnet.chain.robinhood.com for Robinhood Chain and, when you bring funds from another chain, that chain’s server: mainnet.base.org (Base), arb1.arbitrum.io (Arbitrum), ethereum.reth.rs (Ethereum) or 56.rpc.thirdweb.com (BNB Chain). Whoever runs a server can see your IP address and the wallet address or transaction your browser asks about. They follow their own policies.",
        "We may also share data when the law requires it. These companies may be in other countries.",
      ],
    },
    {
      heading: "What is public",
      body: [
        "Payments on Robinhood Chain are public and permanent. Anyone can see the wallet addresses, amounts and times, and nobody can delete them. We do not write emails, names or card details to the blockchain.",
      ],
    },
    {
      heading: "How long we keep it",
      body: [
        "For a single order, the recipient’s email is kept encrypted until the card link has been sent or the order ends without a card. We then delete it and keep only a fingerprint of the address, used for limits and to confirm the recipient.",
        "For a bulk order, each email is kept encrypted until its order is created. If nobody pays for a bulk order within 30 days of its upload, its emails are deleted.",
        "Order, payment and audit records are kept for as long as we need them for accounting, disputes, security and legal duties. Older server logs are deleted automatically as new ones are written.",
      ],
    },
    {
      heading: "What stays in your browser",
      body: [
        "We use browser storage for things the site needs, such as your workspace sign-in for the current tab and your menu setting. Clearing this site’s data in your browser removes them.",
      ],
    },
    {
      heading: "Your choices and rights",
      body: [
        "You can ask for a copy of your data, or ask us to correct or delete it. Depending on where you live, you may also object, ask us to limit its use, or complain to your data protection authority. We may need to keep some records by law, and we cannot change blockchain records.",
        "Recipients have the same rights, even when someone else placed the order. Kestrel is not meant for anyone under 18.",
      ],
    },
    {
      heading: "Security and changes",
      body: [
        "Emails are encrypted while they wait to be used, and connections to the site use HTTPS. No system is perfectly secure, so tell us at once if you think something is wrong.",
        "If this policy changes, we update the date at the top.",
      ],
    },
    {
      heading: "Contact",
      body: ["For any privacy question or request, write to hello@get-kestrel.com."],
    },
  ],
};
