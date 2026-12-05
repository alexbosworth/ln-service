const {deepEqual} = require('node:assert').strict;
const {equal} = require('node:assert').strict;
const {once} = require('node:events');
const {rejects} = require('node:assert').strict;
const test = require('node:test');

const asyncRetry = require('async/retry');
const {spawnLightningCluster} = require('ln-docker-daemons');

const {addPeer} = require('./../../');
const {createInvoice} = require('./../../');
const {deleteForwardingReputations} = require('./../../');
const {getChannels} = require('./../../');
const {getSettlementStatus} = require('./../../');
const {payViaPaymentRequest} = require('./../../');
const {subscribeToForwardRequests} = require('./../../');
const {subscribeToForwards} = require('./../../');
const waitForRoute = require('./../macros/wait_for_route');

const capacity = 1e6;
const interval = 10;
const size = 3;
const times = 3000;
const tokens = 100;

// Subscribing to forwards should give the final outcome of incoming HTLCs
test(`Subscribe to forwards resolved`, async () => {
  const cluster = await spawnLightningCluster({capacity, size});

  const {channels, kill, nodes} = cluster;

  const [{lnd}, target, remote] = nodes;

  const [channel] = channels;

  // Subscriptions are released when the test is over, even when it fails
  const subscriptions = [];

  try {
    await addPeer({lnd, public_key: remote.id, socket: remote.socket});

    await waitForRoute({lnd, tokens, destination: remote.id});

    // LND is not storing resolutions: the lookup method is unavailable
    await rejects(
      getSettlementStatus({
        channel: channel.id,
        lnd: target.lnd,
        payment: Number(),
      }),
      [404, 'LookupHtlcResolutionMethodUninitiated'],
      'LND runs without --store-final-htlc-resolutions'
    );

    const errors = [];
    const pending = [];
    const sub = subscribeToForwards({lnd: target.lnd});
    const updates = [];

    subscriptions.push(sub);

    // LND signals that it is sending events
    const started = once(sub, 'subscribed');

    sub.on('error', err => errors.push(err));
    sub.on('forward', data => updates.push({data, event: 'forward'}));

    sub.on('resolved', data => {
      updates.push({data, event: 'resolved'});

      // Look for the resolved HTLC in the channel it arrived on
      return pending.push(getChannels({lnd: target.lnd}).then(res => {
        const inbound = res.channels.find(n => n.id === data.in_channel);

        return inbound.pending_payments.filter(htlc => {
          return !htlc.is_outgoing && htlc.payment === data.in_payment;
        });
      }));
    });

    // The updates for an incoming HTLC, in the order that they were emitted
    const updatesFor = id => {
      return updates.filter(({data}) => {
        return data.in_channel === channel.id && data.in_payment === id;
      });
    };

    // Wait for an update to arrive
    const waitFor = async find => {
      return await asyncRetry({interval, times}, async () => {
        const got = find();

        if (!got) {
          throw new Error('ExpectedUpdateForIncomingHtlc');
        }

        return got;
      });
    };

    // Wait for the final outcome of an incoming HTLC
    const resolutionOf = async id => {
      const got = await waitFor(() => {
        return updatesFor(id).find(n => n.event === 'resolved');
      });

      return got.data;
    };

    // Intercept forwards, resolving them with the given forward request method
    const intercept = method => {
      const forwards = [];
      const requests = subscribeToForwardRequests({lnd: target.lnd});

      subscriptions.push(requests);

      requests.on('error', err => errors.push(err));

      requests.on('forward_request', forward => {
        forwards.push(forward);

        return method(forward).catch(err => errors.push(err));
      });

      return {forwards, requests};
    };

    // Wait for the events to start before any HTLC is sent
    await started;

    // A forward that is settled by the destination
    {
      const invoice = await createInvoice({tokens, lnd: remote.lnd});

      await payViaPaymentRequest({lnd, request: invoice.request});

      const settle = await waitFor(() => {
        return updates.find(n => n.data.secret === invoice.secret);
      });

      const id = settle.data.in_payment;

      const resolution = await resolutionOf(id);

      equal(resolution.is_onchain, false, 'Regular forward stays off chain');
      equal(resolution.is_settled, true, 'Regular forward is settled');

      const got = updatesFor(id);

      const [last] = got.slice().reverse();

      equal(last.event, 'resolved', 'Regular forward resolution is last');
      equal(got.filter(n => n.event === 'resolved').length, 1, 'One outcome');
      equal(got.indexOf(settle) < got.indexOf(last), true, 'Settle is first');
    }

    await deleteForwardingReputations({lnd});

    // A forward that is rejected through forward requests
    {
      const invoice = await createInvoice({tokens, lnd: remote.lnd});
      const {forwards, requests} = intercept(forward => forward.reject());

      await rejects(
        payViaPaymentRequest({lnd, request: invoice.request}),
        [503, 'PaymentPathfindingFailedToFindPossibleRoute'],
        'Forward is rejected'
      );

      const [forward] = forwards;

      const id = forward.in_payment;

      const resolution = await resolutionOf(id);

      equal(resolution.is_onchain, false, 'Rejected forward stays off chain');
      equal(resolution.is_settled, false, 'Rejected forward is not settled');

      const got = updatesFor(id);

      const failure = got.find(n => n.event === 'forward' && n.data.is_failed);
      const [last] = got.slice().reverse();

      equal(!!failure, true, 'Rejected forward has a failure update');
      equal(last.event, 'resolved', 'Rejected forward resolution is last');
      equal(got.filter(n => n.event === 'resolved').length, 1, 'One outcome');
      equal(got.filter(n => n.data.is_confirmed).length, 0, 'Not settled');

      requests.removeAllListeners();
    }

    await deleteForwardingReputations({lnd});

    // A forward that is settled through forward requests
    {
      const invoice = await createInvoice({tokens, lnd: remote.lnd});
      const {secret} = invoice;

      const {forwards, requests} = intercept(n => n.settle({secret}));

      const paid = await payViaPaymentRequest({lnd, request: invoice.request});

      equal(paid.secret, secret, 'The sender gets the preimage');

      const [forward] = forwards;

      const id = forward.in_payment;

      const resolution = await resolutionOf(id);

      equal(resolution.is_onchain, false, 'Settled forward stays off chain');
      equal(resolution.is_settled, true, 'Settled forward is settled');

      const got = updatesFor(id);

      const settle = got.find(n => n.data.is_confirmed);
      const [last] = got.slice().reverse();

      equal(!!settle, true, 'Settled forward has a settle update');
      equal(settle.data.secret, secret, 'Settle update has the preimage');
      equal(last.event, 'resolved', 'Settled forward resolution is last');
      equal(got.filter(n => n.event === 'resolved').length, 1, 'One outcome');
      equal(got.filter(n => n.data.is_failed).length, 0, 'Not failed');

      requests.removeAllListeners();
    }

    // Every incoming HTLC was resolved once, with nothing left in the channel
    const resolved = updates.filter(n => n.event === 'resolved');

    deepEqual(await Promise.all(pending), resolved.map(() => []), 'Removed');
    deepEqual(errors, [], 'No subscription errors');
  } catch (err) {
    deepEqual(err, null, 'Expected no error');
  } finally {
    subscriptions.forEach(n => n.removeAllListeners());

    await kill({});
  }

  return;
});
