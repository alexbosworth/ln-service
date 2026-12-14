const asyncRetry = require('async/retry');
const {deepStrictEqual} = require('node:assert').strict;
const {ok} = require('node:assert').strict;
const {strictEqual} = require('node:assert').strict;
const test = require('node:test');

const {spawnLightningCluster} = require('ln-docker-daemons');

const {closeChannel} = require('./../../');

const {abs} = Math;
const bumpedFeeRate = 10;
const capacity = 1e6;
const conf = ['--protocol.rbf-coop-close'];
const initialFeeRate = 2;
const interval = 1000;
const isNearRate = (mtokens, rate) => abs(mtokens - rate * 1e3) <= rate * 50;
const peerFeeRate = 5;
const size = 2;
const times = 60;

// Calling close again on an RBF coop close should fee bump the close tx
test(`Close channel with RBF`, async () => {
  const {channels, kill, nodes} = await spawnLightningCluster({
    capacity,
    size,
    lnd_configuration: conf,
  });

  const [control, target] = nodes;

  try {
    const [channelOpen] = channels;

    const outpoint = {
      transaction_id: channelOpen.transaction_id,
      transaction_vout: channelOpen.transaction_vout,
    };

    const initialClose = await closeChannel({
      ...outpoint,
      lnd: control.lnd,
      tokens_per_vbyte: initialFeeRate,
    });

    ok(isNearRate(initialClose.mtokens_per_vbyte, initialFeeRate), 'Rate');

    const bumpedClose = await closeChannel({
      ...outpoint,
      lnd: control.lnd,
      tokens_per_vbyte: bumpedFeeRate,
    });

    ok(isNearRate(bumpedClose.mtokens_per_vbyte, bumpedFeeRate), 'Bumped');

    ok(bumpedClose.transaction_id !== initialClose.transaction_id, 'New tx');
  } finally {
    await kill({});
  }

  return;
});

// A first close that cannot pay for its own tx should return the peer close
test(`Close channel with RBF when the peer pays for the close`, async () => {
  const {channels, kill, nodes} = await spawnLightningCluster({
    capacity,
    size,
    lnd_configuration: conf,
  });

  const [control, target] = nodes;

  try {
    const [channelOpen] = channels;

    const outpoint = {
      transaction_id: channelOpen.transaction_id,
      transaction_vout: channelOpen.transaction_vout,
    };

    const targetResult = {};

    // The target has no balance to pay for a close tx of its own
    closeChannel({...outpoint, lnd: target.lnd})
      .then(res => targetResult.res = res)
      .catch(err => targetResult.err = err);

    const controlClose = await closeChannel({
      ...outpoint,
      lnd: control.lnd,
      tokens_per_vbyte: peerFeeRate,
    });

    // Mine blocks until the target close returns, it should not need any
    await asyncRetry({interval, times}, async () => {
      await control.generate({count: 1});

      if (!targetResult.res && !targetResult.err) {
        throw new Error('ExpectedTargetCloseChannelResult');
      }
    });

    deepStrictEqual(targetResult.err, undefined, 'Got no close error');

    strictEqual(
      targetResult.res.transaction_id,
      controlClose.transaction_id,
      'Got the peer close tx'
    );

    ok(
      isNearRate(targetResult.res.mtokens_per_vbyte, peerFeeRate),
      'Got the peer close tx rate'
    );
  } finally {
    await kill({});
  }

  return;
});
