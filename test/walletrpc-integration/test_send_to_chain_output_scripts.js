const {createHash} = require('node:crypto');
const {deepEqual} = require('node:assert').strict;
const {equal} = require('node:assert').strict;
const {ok} = require('node:assert').strict;
const test = require('node:test');

const asyncRetry = require('async/retry');
const {componentsOfTransaction} = require('@alexbosworth/blockchain');
const {scriptElementsAsScript} = require('@alexbosworth/blockchain');
const {sizeOfTransaction} = require('@alexbosworth/blockchain');
const {spawnLightningCluster} = require('ln-docker-daemons');

const {getChainTransactions} = require('./../../');
const {sendToChainOutputScripts} = require('./../../');

const {abs} = Math;
const confirmationCount = 6;
const count = 100;
const feeMtokensPerVbyte = 2500;
const {from} = Buffer;
const interval = 10;
const OP_0 = 0x00;
const OP_TRUE = 0x51;
const sha256 = buffer => createHash('sha256').update(buffer).digest();
const size = 2;
const times = 1000;
const tokens = 1e6;

// Sending to chain output scripts should result in on-chain sent funds
test(`Send to chain output scripts`, async () => {
  const {kill, nodes} = await spawnLightningCluster({size});

  const [{generate, lnd}] = nodes;

  await generate({count});

  // Pay to a P2WSH script, Bitcoin Core rejects burning funds to OP_RETURN
  const elements = [OP_0, sha256(from([OP_TRUE]))];

  const {script} = scriptElementsAsScript({elements});

  const sendTo = [{script, tokens}];

  const sent = await sendToChainOutputScripts({lnd, send_to: sendTo});

  const outs = componentsOfTransaction({transaction: sent.transaction}).outputs
    .filter(n => n.tokens === tokens);

  // The output script is present in the tx
  deepEqual(outs, sendTo, 'Got expected outputs');

  // Generate to confirm the tx
  await generate({count: confirmationCount});

  await asyncRetry({interval, times}, async () => {
    const {transactions} = await getChainTransactions({lnd});

    const tx = transactions.find(n => n.transaction === sent.transaction);

    if (!!tx.is_confirmed) {
      return;
    }

    throw new Error('WaitingForTransactionConfirmationPickup');
  });

  const {transactions} = await getChainTransactions({lnd});

  const tx = transactions.find(n => n.transaction === sent.transaction) || {};

  equal(tx.is_confirmed, true, 'Transaction is confirmed');

  // Sending at a millitokens fee rate should pay that precise fee rate
  const precise = await sendToChainOutputScripts({
    lnd,
    fee_mtokens_per_vbyte: feeMtokensPerVbyte,
    send_to: sendTo,
  });

  const preciseTx = await asyncRetry({interval, times}, async () => {
    const {transactions} = await getChainTransactions({lnd});

    const tx = transactions.find(n => n.transaction === precise.transaction);

    if (!tx || tx.fee === undefined) {
      throw new Error('WaitingForPreciseFeeTransactionPickup');
    }

    return tx;
  });

  const {vsize} = sizeOfTransaction({transaction: precise.transaction});

  const paidRate = preciseTx.fee * 1e3 / vsize;

  // The rate is rounded up to whole tokens per kw, then the fee to tokens
  ok(abs(paidRate - feeMtokensPerVbyte) <= 25, 'Paid the millitokens rate');

  await kill({});

  return;
});
