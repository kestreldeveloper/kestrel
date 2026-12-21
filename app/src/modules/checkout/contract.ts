import {
  encodeAbiParameters,
  encodeFunctionData,
  type Hex,
  hashDomain,
  keccak256,
  pad,
  parseAbi,
  parseAbiParameters,
  toHex,
} from 'viem';
import { config } from '../../config';
import { publicClient } from '../../lib/viem';
import {
  type Call,
  type ContractOrder,
  checkoutPayAbi,
  PERMIT_CHAIN_ID,
  PERMIT_TYPES,
  type PermitTypedData,
  type WireContract,
} from '../../shared/decode';

// KestrelCheckout wallet path (spec section 3, todo 04). ABI fragments are written by hand on purpose: the contract
// build output is not an input of the app. The Order struct and the event below are the final shapes (r1a pay-01:
// `payer` in the Order, pay/payWithPermit require order.payer == msg.sender).

export const ORDER_TYPE =
  'Order(bytes32 orderId,bytes32 relayRequestId,address payer,address depository,uint256 depositAmount,uint256 feeAmount,address feeSafe,uint256 deadline)';
export const ORDER_TYPEHASH = keccak256(toHex(ORDER_TYPE));

export const checkoutEventsAbi = parseAbi([
  'event CheckoutReceipt(bytes32 indexed orderHash, bytes32 indexed relayRequestId, address indexed payer, uint256 amountIn, uint256 fee)',
]);

/**
 * The Relay depository's deposit events on 4663 (no field indexed). Checked on 2026-12-20 against a live
 * depositErc20 log of 0x4cd0...bc31: topic0 = keccak("RelayErc20Deposit(address,address,uint256,bytes32)"), data =
 * depositor, token, amount, id (docs/research/chain-facts.md).
 */
export const depositoryEventsAbi = parseAbi([
  'event RelayErc20Deposit(address from, address token, uint256 amount, bytes32 id)',
]);

/** USDG's permit domain version. USDG has no version() or eip712Domain(); "1" reproduces DOMAIN_SEPARATOR(). */
export const USDG_PERMIT_VERSION = '1';

/** Kestrel order id ("ord_" + 32 hex) as the bytes32 the contract stores: left-padded, so it maps back. */
export function orderIdBytes32(orderId: string): Hex {
  const m = /^ord_([0-9a-f]{32})$/.exec(orderId);
  if (!m) throw new Error('bad order id');
  return pad(`0x${m[1]}` as Hex, { size: 32 });
}

/** EIP-712 struct hash of an order: what KestrelCheckout.hashOrder returns and CheckoutReceipt carries. */
export function hashOrder(o: ContractOrder): Hex {
  return keccak256(
    encodeAbiParameters(
      parseAbiParameters('bytes32, bytes32, bytes32, address, address, uint256, uint256, address, uint256'),
      [
        ORDER_TYPEHASH,
        o.orderId,
        o.relayRequestId,
        o.payer as Hex,
        o.depository as Hex,
        o.depositAmount,
        o.feeAmount,
        o.feeSafe as Hex,
        o.deadline,
      ],
    ),
  );
}

/** The call template: v, r and s are zero until the buyer's permit signature fills them. */
export function payWithPermitCall(checkout: string, order: ContractOrder, permitDeadline: bigint): Call {
  return {
    to: checkout.toLowerCase() as `0x${string}`,
    data: encodeFunctionData({
      abi: checkoutPayAbi,
      functionName: 'payWithPermit',
      args: [
        {
          ...order,
          payer: order.payer as Hex,
          depository: order.depository as Hex,
          feeSafe: order.feeSafe as Hex,
        },
        permitDeadline,
        0,
        pad('0x00', { size: 32 }),
        pad('0x00', { size: 32 }),
      ],
    }),
    value: 0n,
  };
}

const usdgReadAbi = parseAbi([
  'function name() view returns (string)',
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
  'function nonces(address owner) view returns (uint256)',
]);

/** Injectable for tests (the integration test points it at a local fork). */
export const contractDeps = {
  checkout: () => config.CHECKOUT_ADDRESS,
  read: async <T>(fn: 'name' | 'DOMAIN_SEPARATOR' | 'nonces', args: readonly unknown[] = []): Promise<T> =>
    (await publicClient.readContract({
      address: config.USDG_ADDRESS as `0x${string}`,
      abi: usdgReadAbi,
      functionName: fn,
      args: args as never,
    })) as T,
  now: () => Date.now(),
};

type Domain = PermitTypedData['domain'];
let cachedDomain: { domain: Domain; at: number } | null = null;
const DOMAIN_TTL_MS = 10 * 60_000;

/** Test hook: forget the cached domain. */
export function resetPermitDomainCache(): void {
  cachedDomain = null;
}

/**
 * USDG's permit domain, read from the live contract: name() plus the fixed version, checked against
 * DOMAIN_SEPARATOR(). A mismatch (an upgrade changed the domain) fails closed: no contract path is offered.
 */
export async function usdgPermitDomain(): Promise<Domain> {
  if (cachedDomain && contractDeps.now() - cachedDomain.at < DOMAIN_TTL_MS) return cachedDomain.domain;
  const [name, separator] = await Promise.all([
    contractDeps.read<string>('name'),
    contractDeps.read<Hex>('DOMAIN_SEPARATOR'),
  ]);
  const domain: Domain = {
    name,
    version: USDG_PERMIT_VERSION,
    chainId: PERMIT_CHAIN_ID,
    verifyingContract: config.USDG_ADDRESS.toLowerCase(),
  };
  const computed = hashDomain({
    domain: {
      ...domain,
      chainId: BigInt(domain.chainId),
      verifyingContract: domain.verifyingContract as Hex,
    },
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
      ],
    },
  });
  if (computed.toLowerCase() !== separator.toLowerCase())
    throw new Error('USDG permit domain does not match DOMAIN_SEPARATOR()');
  cachedDomain = { domain, at: contractDeps.now() };
  return domain;
}

/** The permit the buyer signs: owner = buyer, spender = checkout, value = deposit + fee, deadline = order deadline. */
export async function buildPermit(
  checkout: string,
  order: ContractOrder,
): Promise<PermitTypedData & { types: typeof PERMIT_TYPES }> {
  const [domain, nonce] = await Promise.all([
    usdgPermitDomain(),
    contractDeps.read<bigint>('nonces', [order.payer]),
  ]);
  return {
    domain,
    types: PERMIT_TYPES,
    primaryType: 'Permit',
    message: {
      owner: order.payer.toLowerCase(),
      spender: checkout.toLowerCase(),
      value: order.depositAmount + order.feeAmount,
      nonce,
      deadline: order.deadline,
    },
  };
}

/** JSON form of the contract section (amounts as decimal strings). */
export function contractToWire(order: ContractOrder, permit: PermitTypedData): WireContract {
  return {
    order: {
      orderId: order.orderId,
      relayRequestId: order.relayRequestId,
      payer: order.payer.toLowerCase(),
      depository: order.depository.toLowerCase(),
      depositAmount: order.depositAmount.toString(),
      feeAmount: order.feeAmount.toString(),
      feeSafe: order.feeSafe.toLowerCase(),
      deadline: order.deadline.toString(),
    },
    permitTypedData: {
      domain: permit.domain,
      types: Object.fromEntries(Object.entries(permit.types).map(([k, v]) => [k, v.map((f) => ({ ...f }))])),
      primaryType: permit.primaryType,
      message: {
        owner: permit.message.owner,
        spender: permit.message.spender,
        value: permit.message.value.toString(),
        nonce: permit.message.nonce.toString(),
        deadline: permit.message.deadline.toString(),
      },
    },
  };
}
