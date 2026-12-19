// Live Relay EXACT_OUTPUT quote, 2026-12-19: 53.04 USDG to the buyer on Robinhood Chain paid from USDC on Arbitrum.
// Buyer 0x1111..., invoice address 0x2222... (stand-ins). Every 32-byte value is a public Relay id or calldata.
export default {
  requestId: '0x1797708141cbd415b36318cfdfedc22279eb8df1fb69144abd6496b28abd0a33', // not-a-key: public Relay id or calldata
  steps: [
    {
      id: 'approve',
      action: 'Confirm transaction in your wallet',
      description: 'Sign an approval for USDC',
      kind: 'transaction',
      items: [
        {
          status: 'incomplete',
          data: {
            from: '0x1111111111111111111111111111111111111111',
            to: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
            data: '0x095ea7b30000000000000000000000004cd00e387622c35bddb9b4c962c136462338bc3100000000000000000000000000000000000000000000000000000000032a26aa', // not-a-key: public Relay id or calldata
            value: '0',
            chainId: 42161,
            gas: '73439',
            maxFeePerGas: '22004400',
            maxPriorityFeePerGas: '0',
          },
        },
      ],
      requestId: '0x1797708141cbd415b36318cfdfedc22279eb8df1fb69144abd6496b28abd0a33', // not-a-key: public Relay id or calldata
    },
    {
      id: 'deposit',
      action: 'Confirm transaction in your wallet',
      description: 'Depositing funds to the relayer to execute the swap for USDG',
      kind: 'transaction',
      items: [
        {
          status: 'incomplete',
          data: {
            from: '0x1111111111111111111111111111111111111111',
            to: '0x4cd00e387622c35bddb9b4c962c136462338bc31',
            data: '0xe80179520000000000000000000000001111111111111111111111111111111111111111000000000000000000000000af88d065e77c8cc2239327c5edb3a432268e583100000000000000000000000000000000000000000000000000000000032a26aad443505f1895a60441d80267a314e45719d8386b7a2ee377bf7524e944df6efb', // not-a-key: public Relay id or calldata
            value: '0',
            chainId: 42161,
            gas: '76619',
            maxFeePerGas: '22004400',
            maxPriorityFeePerGas: '0',
          },
          check: {
            endpoint:
              '/intents/status?requestId=0x1797708141cbd415b36318cfdfedc22279eb8df1fb69144abd6496b28abd0a33', // not-a-key: public Relay id or calldata
            method: 'GET',
          },
        },
      ],
      requestId: '0x1797708141cbd415b36318cfdfedc22279eb8df1fb69144abd6496b28abd0a33', // not-a-key: public Relay id or calldata
      depositAddress: '',
    },
  ],
  fees: {
    gas: {
      currency: {
        chainId: 42161,
        address: '0x0000000000000000000000000000000000000000',
        symbol: 'ETH',
        name: 'Ether',
        decimals: 18,
        metadata: {
          logoURI: 'https://assets.relay.link/icons/1/light.png',
          verified: true,
        },
      },
      amount: '1685955123600',
      amountFormatted: '0.0000016859551236',
      amountUsd: '0.002613',
      minimumAmount: '1685955123600',
    },
    relayer: {
      currency: {
        chainId: 42161,
        address: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
        symbol: 'USDC',
        name: 'USD Coin',
        decimals: 6,
        metadata: {
          logoURI: 'https://ethereum-optimism.github.io/data/USDC/logo.png',
          verified: true,
        },
      },
      amount: '33517',
      amountFormatted: '0.033517',
      amountUsd: '0.033512',
      minimumAmount: '33517',
    },
    relayerGas: {
      currency: {
        chainId: 42161,
        address: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
        symbol: 'USDC',
        name: 'USD Coin',
        decimals: 6,
        metadata: {
          logoURI: 'https://ethereum-optimism.github.io/data/USDC/logo.png',
          verified: true,
        },
      },
      amount: '2904',
      amountFormatted: '0.002904',
      amountUsd: '0.002904',
      minimumAmount: '2904',
    },
    relayerService: {
      currency: {
        chainId: 42161,
        address: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
        symbol: 'USDC',
        name: 'USD Coin',
        decimals: 6,
        metadata: {
          logoURI: 'https://ethereum-optimism.github.io/data/USDC/logo.png',
          verified: true,
        },
      },
      amount: '30613',
      amountFormatted: '0.030613',
      amountUsd: '0.030609',
      minimumAmount: '30613',
    },
    app: {
      currency: {
        chainId: 42161,
        address: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
        symbol: 'USDC',
        name: 'USD Coin',
        decimals: 6,
        metadata: {
          logoURI: 'https://ethereum-optimism.github.io/data/USDC/logo.png',
          verified: true,
        },
      },
      amount: '0',
      amountFormatted: '0.0',
      amountUsd: '0',
      minimumAmount: '0',
    },
    subsidized: {
      currency: {
        chainId: 42161,
        address: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
        symbol: 'USDC',
        name: 'USD Coin',
        decimals: 6,
        metadata: {
          logoURI: 'https://ethereum-optimism.github.io/data/USDC/logo.png',
          verified: true,
        },
      },
      amount: '0',
      amountFormatted: '0.0',
      amountUsd: '0',
      minimumAmount: '0',
    },
  },
  details: {
    operation: 'swap',
    sender: '0x1111111111111111111111111111111111111111',
    recipient: '0x1111111111111111111111111111111111111111',
    currencyIn: {
      currency: {
        chainId: 42161,
        address: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
        symbol: 'USDC',
        name: 'USD Coin',
        decimals: 6,
        metadata: {
          logoURI: 'https://ethereum-optimism.github.io/data/USDC/logo.png',
          verified: true,
        },
      },
      amount: '53094058',
      amountFormatted: '53.094058',
      amountUsd: '53.086306',
      minimumAmount: '53094058',
    },
    currencyOut: {
      currency: {
        chainId: 4663,
        address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168',
        symbol: 'USDG',
        name: 'Global Dollar',
        decimals: 6,
        metadata: {
          logoURI: 'https://assets.coingecko.com/coins/images/51281/standard/GDN_USDG_Token_200x200.png',
          verified: true,
        },
      },
      amount: '53040000',
      amountFormatted: '53.04',
      amountUsd: '53.034537',
      minimumAmount: '53040000',
    },
    refundCurrency: {
      currency: {
        chainId: 42161,
        address: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
        symbol: 'USDC',
        name: 'USD Coin',
        decimals: 6,
        metadata: {
          logoURI: 'https://ethereum-optimism.github.io/data/USDC/logo.png',
          verified: true,
        },
      },
      amount: '53094058',
      amountFormatted: '53.094058',
      amountUsd: '53.086306',
      minimumAmount: '53094058',
    },
    totalImpact: {
      usd: '-0.051769',
      percent: '-0.10',
    },
    swapImpact: {
      usd: '-0.018257',
      percent: '-0.03',
    },
    expandedPriceImpact: {
      swap: {
        usd: '-0.023560',
      },
      execution: {
        usd: '-0.022904',
      },
      relay: {
        usd: '-0.005305',
      },
      app: {
        usd: '0',
      },
      sponsored: {
        usd: '0',
      },
    },
    rate: '0.9989818446350438',
    slippageTolerance: {
      total: '200',
      origin: {
        usd: '0.000000',
        value: '0',
        percent: '0.00',
      },
      destination: {
        usd: '0.000000',
        value: '0',
        percent: '0.00',
      },
    },
    timeEstimate: 1,
    userBalance: '0',
    isFixedRate: false,
    marketRateCharge: null,
    route: {
      origin: {
        inputCurrency: {
          currency: {
            chainId: 42161,
            address: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
            symbol: 'USDC',
            name: 'USD Coin',
            decimals: 6,
            metadata: {
              logoURI: 'https://ethereum-optimism.github.io/data/USDC/logo.png',
              verified: true,
            },
          },
          amount: '53094058',
          amountFormatted: '53.094058',
          amountUsd: '53.086306',
          minimumAmount: '53094058',
        },
        outputCurrency: {
          currency: {
            chainId: 42161,
            address: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
            symbol: 'USDC',
            name: 'USD Coin',
            decimals: 6,
            metadata: {
              logoURI: 'https://ethereum-optimism.github.io/data/USDC/logo.png',
              verified: true,
            },
          },
          amount: '53094058',
          amountFormatted: '53.094058',
          amountUsd: '53.086306',
          minimumAmount: '53094058',
        },
        router: 'relay',
      },
      destination: {
        inputCurrency: {
          currency: {
            chainId: 4663,
            address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168',
            symbol: 'USDG',
            name: 'Global Dollar',
            decimals: 6,
            metadata: {
              logoURI: 'https://assets.coingecko.com/coins/images/51281/standard/GDN_USDG_Token_200x200.png',
              verified: true,
            },
          },
          amount: '53040000',
          amountFormatted: '53.04',
          amountUsd: '53.034537',
          minimumAmount: '53040000',
        },
        outputCurrency: {
          currency: {
            chainId: 4663,
            address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168',
            symbol: 'USDG',
            name: 'Global Dollar',
            decimals: 6,
            metadata: {
              logoURI: 'https://assets.coingecko.com/coins/images/51281/standard/GDN_USDG_Token_200x200.png',
              verified: true,
            },
          },
          amount: '53040000',
          amountFormatted: '53.04',
          amountUsd: '53.034537',
          minimumAmount: '53040000',
        },
        router: 'relay',
      },
    },
  },
  protocol: {
    v2: {
      orderId: '0xd443505f1895a60441d80267a314e45719d8386b7a2ee377bf7524e944df6efb', // not-a-key: public Relay id or calldata
      hubType: 'onchain',
      orderData: {
        version: 'v1',
        solverChainId: 'base',
        solver: '0xf70da97812cb96acdf810712aa562db8dfa3dbef',
        salt: '0x87991be2a6d3d86fa3df34b4dac48c8be34b2dd63f789951d7025aa626eab9b9', // not-a-key: public Relay id or calldata
        inputs: [
          {
            payment: {
              chainId: 'arbitrum',
              currency: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
              amount: '53094058',
              weight: '1',
            },
            refunds: [
              {
                chainId: 'arbitrum',
                recipient: '0x1111111111111111111111111111111111111111',
                currency: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
                minimumAmount: '0',
                deadline: 1798312941,
                extraData: '0x0000000000000000000000000729e2a4716d9f7dd17858d5d504426d228697f7', // not-a-key: public Relay id or calldata
              },
              {
                chainId: 'robinhood',
                recipient: '0x1111111111111111111111111111111111111111',
                currency: '0x5fc5360d0400a0fd4f2af552add042d716f1d168',
                minimumAmount: '0',
                deadline: 1798312941,
                extraData: '0x0000000000000000000000000729e2a4716d9f7dd17858d5d504426d228697f7', // not-a-key: public Relay id or calldata
              },
            ],
          },
        ],
        output: {
          chainId: 'robinhood',
          payments: [
            {
              recipient: '0x1111111111111111111111111111111111111111',
              currency: '0x5fc5360d0400a0fd4f2af552add042d716f1d168',
              minimumAmount: '53040000',
              expectedAmount: '53040000',
            },
          ],
          calls: [],
          deadline: 1798312941,
          extraData: '0x0000000000000000000000000729e2a4716d9f7dd17858d5d504426d228697f7', // not-a-key: public Relay id or calldata
        },
        fees: [],
      },
      paymentDetails: {
        chainId: 'arbitrum',
        depository: '0x4cd00e387622c35bddb9b4c962c136462338bc31',
        currency: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
        amount: '53094058',
      },
    },
  },
};
