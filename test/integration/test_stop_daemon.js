const {fail} = require('node:assert').strict;
const {strictEqual} = require('node:assert').strict;
const test = require('node:test');

const asyncRetry = require('async/retry');
const {spawnLightningCluster} = require('ln-docker-daemons');

const {getWalletInfo} = require('./../../');
const {stopDaemon} = require('./../../');

const interval = 100;
const offline = 'FailedToConnectToDaemon';
const times = 300;
const unconfirmedStop = 'UnconfirmedDaemonStop';

// Stopping the daemon should gracefully shut down the daemon
test(`Stop daemon`, async t => {
  const [{kill, lnd}] = (await spawnLightningCluster({})).nodes;

  // Stop the spawned nodes whether the test passes or fails
  t.after(() => kill({}));

  try {
    await stopDaemon({lnd});
  } catch (err) {
    const [, message] = err;

    // LND can drop the connection before it answers the stop request
    if (message !== unconfirmedStop) {
      throw err;
    }

    // The stop was sent, so wait for LND to finish going down
    await asyncRetry({interval, times}, async () => {
      try {
        await getWalletInfo({lnd});
      } catch (err) {
        const [, message] = err;

        if (message === offline) {
          return;
        }
      }

      throw new Error('ExpectedDaemonToStopAfterUnconfirmedStop');
    });
  }

  try {
    const walletInfo = await getWalletInfo({lnd});

    fail('Daemon should be offline');
  } catch (err) {
    const [code, message] = err;

    strictEqual(code, 503, 'Error code indicates daemon offline');
    strictEqual(message, 'FailedToConnectToDaemon', 'Error indicates offline');
  }

  return;
});
