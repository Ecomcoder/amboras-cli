/** A deterministic action list the size of the real one (~1,300 actions, ~210 KB). */
export interface FixtureAction {
  name: string;
  tool: string;
  mode: 'read' | 'write';
  summary: string;
  available: boolean;
  reason?: string;
}

const AREAS = [
  'orders', 'products', 'customers', 'inventory', 'checkout', 'store', 'discounts', 'shipping', 'payments',
  'analytics', 'themes', 'plugins', 'domains', 'markets', 'giftcards', 'collections', 'categories', 'taxes',
  'returns', 'reviews', 'segments', 'metafields', 'emails', 'subscriptions', 'media', 'pages',
];
const EXTRA_RESOURCES = ['settings', 'rules', 'exports', 'imports', 'tags', 'notes', 'events'];
const VERBS: [string, 'read' | 'write'][] = [
  ['list', 'read'], ['get', 'read'], ['count', 'read'], ['create', 'write'], ['update', 'write'], ['delete', 'write'],
];

export function fixtureActions(): FixtureAction[] {
  const out: FixtureAction[] = [];
  const add = (name: string, mode: 'read' | 'write', summary?: string): void => {
    const area = name.split('.')[0]!;
    out.push({
      name,
      tool: `${area}_${mode}`,
      mode,
      summary: summary ?? `${mode === 'read' ? 'Reads' : 'Changes'} ${name.split('.').slice(0, 2).join(' ')} (${name.split('.').at(-1)}), with the fields and filters the store's plan allows.`,
      available: true,
    });
  };
  for (const area of AREAS) {
    for (const resource of [area, ...EXTRA_RESOURCES]) {
      if (area === 'store' && resource === 'store') continue;
      for (const [verb, mode] of VERBS) add(`${area}.${resource}.${verb}`, mode);
    }
  }
  add('orders.orders.cancel', 'write', 'Cancel an order');
  add('checkout.design.get', 'read', 'Read the checkout design');
  add('checkout.design.update', 'write', 'Change the checkout design');
  add('store.connected_stores.list', 'read', 'List the stores this connection serves');
  add('store.details.get', 'read', 'Read the store');
  out.push({ name: 'payments.payouts.create', tool: 'payments_write', mode: 'write', summary: 'Create a payout', available: false, reason: 'owner only' });
  return out;
}
