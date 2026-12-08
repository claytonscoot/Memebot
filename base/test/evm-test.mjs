// Checks base/evm.mjs against values produced by viem 2.x (same key, same transaction). Run: node base/test/evm-test.mjs
import {addressOf, signTx1559} from '../evm.mjs';
const pk = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318'; // public test key, never funded
const tx = {nonce: 7, maxPriorityFeePerGas: 1000000n, maxFeePerGas: 20000000n, gas: 210000n, to: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', value: 0n, data: '0x095ea7b3'};
const ok1 = addressOf(pk) === '0x2c7536E3605D9C16a7a3D7b1898e529396a65c23', ok2 = signTx1559(tx, pk) === '0x02f87082210507830f42408401312d008303345094833589fcd6edb6e08f4c7c32d4f71b54bda029138084095ea7b3c080a0ce53e698781654f08cf17757e422485db2c83eb5bf9ca4de0e33db04b141b9ffa0734152efdf9fc7d3669db4378b854d6a47bbaccbc7f65124d5203cf628ab61b6';
console.log('address', ok1 ? 'OK' : 'FAIL', '| signed tx', ok2 ? 'OK' : 'FAIL'); if (!ok1 || !ok2) process.exit(1);
