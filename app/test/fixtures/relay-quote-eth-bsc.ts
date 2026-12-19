// Live Relay EXACT_OUTPUT quote, 2026-12-19: 52.25 USDT on BNB Chain paid from ETH on Robinhood Chain (one native deposit).
// Buyer 0x1111..., invoice address 0x2222... (stand-ins). Every 32-byte value is a public Relay id or calldata.
export default {
  requestId: '0x1797708112ea9ea4d43ca6002e88f52e3482130041a47f4ae9b5c9c107f10cd0', // not-a-key: public Relay id or calldata
  steps: [
    {
      id: 'deposit',
      action: 'Confirm transaction in your wallet',
      description: 'Depositing funds to the relayer to execute the swap for USDT',
      kind: 'transaction',
      items: [
        {
          status: 'incomplete',
          data: {
            from: '0x1111111111111111111111111111111111111111',
            to: '0x4cd00e387622c35bddb9b4c962c136462338bc31',
            data: '0x49290c1c0000000000000000000000001111111111111111111111111111111111111111466b1437ed06b93f1970788c0f181fe9e3ac9e1a4f22fda908f2a229a717ad2f', // not-a-key: public Relay id or calldata
            value: '33815285386836164',
            chainId: 4663,
            gas: '32858',
            maxFeePerGas: '28008400',
            maxPriorityFeePerGas: '0',
          },
          check: {
            endpoint:
              '/intents/status?requestId=0x1797708112ea9ea4d43ca6002e88f52e3482130041a47f4ae9b5c9c107f10cd0', // not-a-key: public Relay id or calldata
            method: 'GET',
          },
        },
      ],
      requestId: '0x1797708112ea9ea4d43ca6002e88f52e3482130041a47f4ae9b5c9c107f10cd0', // not-a-key: public Relay id or calldata
      depositAddress: '',
    },
  ],
  fees: {
    gas: {
      currency: {
        chainId: 4663,
        address: '0x0000000000000000000000000000000000000000',
        symbol: 'ETH',
        name: 'Ether',
        decimals: 18,
        metadata: {
          logoURI: 'https://assets.relay.link/icons/1/light.png',
          verified: true,
        },
      },
      amount: '920300007200',
      amountFormatted: '0.0000009203000072',
      amountUsd: '0.001426',
      minimumAmount: '920300007200',
    },
    relayer: {
      currency: {
        chainId: 4663,
        address: '0x0000000000000000000000000000000000000000',
        symbol: 'ETH',
        name: 'Ether',
        decimals: 18,
        metadata: {
          logoURI: 'https://assets.relay.link/icons/1/light.png',
          verified: true,
        },
      },
      amount: '87811771300003',
      amountFormatted: '0.000087811771300003',
      amountUsd: '0.136077',
      minimumAmount: '87811771300003',
    },
    relayerGas: {
      currency: {
        chainId: 4663,
        address: '0x0000000000000000000000000000000000000000',
        symbol: 'ETH',
        name: 'Ether',
        decimals: 18,
        metadata: {
          logoURI: 'https://assets.relay.link/icons/1/light.png',
          verified: true,
        },
      },
      amount: '750861910220',
      amountFormatted: '0.00000075086191022',
      amountUsd: '0.001164',
      minimumAmount: '750861910220',
    },
    relayerService: {
      currency: {
        chainId: 4663,
        address: '0x0000000000000000000000000000000000000000',
        symbol: 'ETH',
        name: 'Ether',
        decimals: 18,
        metadata: {
          logoURI: 'https://assets.relay.link/icons/1/light.png',
          verified: true,
        },
      },
      amount: '87060909389783',
      amountFormatted: '0.000087060909389783',
      amountUsd: '0.134913',
      minimumAmount: '87060909389783',
    },
    app: {
      currency: {
        chainId: 4663,
        address: '0x0000000000000000000000000000000000000000',
        symbol: 'ETH',
        name: 'Ether',
        decimals: 18,
        metadata: {
          logoURI: 'https://assets.relay.link/icons/1/light.png',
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
        chainId: 4663,
        address: '0x0000000000000000000000000000000000000000',
        symbol: 'ETH',
        name: 'Ether',
        decimals: 18,
        metadata: {
          logoURI: 'https://assets.relay.link/icons/1/light.png',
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
    recipient: '0x2222222222222222222222222222222222222222',
    currencyIn: {
      currency: {
        chainId: 4663,
        address: '0x0000000000000000000000000000000000000000',
        symbol: 'ETH',
        name: 'Ether',
        decimals: 18,
        metadata: {
          logoURI: 'https://assets.relay.link/icons/1/light.png',
          verified: true,
        },
      },
      amount: '33815285386836164',
      amountFormatted: '0.033815285386836164',
      amountUsd: '52.401679',
      minimumAmount: '33815285386836164',
    },
    currencyOut: {
      currency: {
        chainId: 56,
        address: '0x55d398326f99059ff775485246999027b3197955',
        symbol: 'USDT',
        name: 'Tether USD',
        decimals: 18,
        metadata: {
          logoURI: 'https://coin-images.coingecko.com/coins/images/39963/large/usdt.png?1724952731',
          verified: true,
        },
      },
      amount: '52250000000000000000',
      amountFormatted: '52.25',
      amountUsd: '52.208461',
      minimumAmount: '52250000000000000000',
    },
    refundCurrency: {
      currency: {
        chainId: 4663,
        address: '0x0000000000000000000000000000000000000000',
        symbol: 'ETH',
        name: 'Ether',
        decimals: 18,
        metadata: {
          logoURI: 'https://assets.relay.link/icons/1/light.png',
          verified: true,
        },
      },
      amount: '33815285386836164',
      amountFormatted: '0.033815285386836164',
      amountUsd: '52.401679',
      minimumAmount: '33815285386836164',
    },
    totalImpact: {
      usd: '-0.193218',
      percent: '-0.37',
    },
    swapImpact: {
      usd: '-0.057141',
      percent: '-0.11',
    },
    expandedPriceImpact: {
      swap: {
        usd: '-0.140673',
      },
      execution: {
        usd: '-0.021172',
      },
      relay: {
        usd: '-0.031373',
      },
      app: {
        usd: '0',
      },
      sponsored: {
        usd: '0',
      },
    },
    rate: '1545.1592202247161',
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
            chainId: 4663,
            address: '0x0000000000000000000000000000000000000000',
            symbol: 'ETH',
            name: 'Ether',
            decimals: 18,
            metadata: {
              logoURI: 'https://assets.relay.link/icons/1/light.png',
              verified: true,
            },
          },
          amount: '33815285386836164',
          amountFormatted: '0.033815285386836164',
          amountUsd: '52.401679',
          minimumAmount: '33815285386836164',
        },
        outputCurrency: {
          currency: {
            chainId: 4663,
            address: '0x0000000000000000000000000000000000000000',
            symbol: 'ETH',
            name: 'Ether',
            decimals: 18,
            metadata: {
              logoURI: 'https://assets.relay.link/icons/1/light.png',
              verified: true,
            },
          },
          amount: '33815285386836164',
          amountFormatted: '0.033815285386836164',
          amountUsd: '52.401679',
          minimumAmount: '33815285386836164',
        },
        router: 'relay',
      },
      destination: {
        inputCurrency: {
          currency: {
            chainId: 56,
            address: '0x55d398326f99059ff775485246999027b3197955',
            symbol: 'USDT',
            name: 'Tether USD',
            decimals: 18,
            metadata: {
              logoURI: 'https://coin-images.coingecko.com/coins/images/39963/large/usdt.png?1724952731',
              verified: true,
            },
          },
          amount: '52250000000000000000',
          amountFormatted: '52.25',
          amountUsd: '52.208461',
          minimumAmount: '52250000000000000000',
        },
        outputCurrency: {
          currency: {
            chainId: 56,
            address: '0x55d398326f99059ff775485246999027b3197955',
            symbol: 'USDT',
            name: 'Tether USD',
            decimals: 18,
            metadata: {
              logoURI: 'https://coin-images.coingecko.com/coins/images/39963/large/usdt.png?1724952731',
              verified: true,
            },
          },
          amount: '52250000000000000000',
          amountFormatted: '52.25',
          amountUsd: '52.208461',
          minimumAmount: '52250000000000000000',
        },
        router: 'relay',
      },
    },
  },
  protocol: {
    v2: {
      orderId: '0x466b1437ed06b93f1970788c0f181fe9e3ac9e1a4f22fda908f2a229a717ad2f', // not-a-key: public Relay id or calldata
      hubType: 'onchain',
      orderData: {
        version: 'v1',
        solverChainId: 'base',
        solver: '0xf70da97812cb96acdf810712aa562db8dfa3dbef',
        salt: '0xa5c19262ed5a8a80907224f12c0a4ed8afff3e858692f0ceb8cce9a1d7426926', // not-a-key: public Relay id or calldata
        inputs: [
          {
            payment: {
              chainId: 'robinhood',
              currency: '0x0000000000000000000000000000000000000000',
              amount: '33815285386836164',
              weight: '1',
            },
            refunds: [
              {
                chainId: 'robinhood',
                recipient: '0x1111111111111111111111111111111111111111',
                currency: '0x0000000000000000000000000000000000000000',
                minimumAmount: '0',
                deadline: 1798312912,
                extraData: '0x0000000000000000000000000729e2a4716d9f7dd17858d5d504426d228697f7', // not-a-key: public Relay id or calldata
              },
              {
                chainId: 'bnb',
                recipient: '0x2222222222222222222222222222222222222222',
                currency: '0x55d398326f99059ff775485246999027b3197955',
                minimumAmount: '0',
                deadline: 1798312912,
                extraData: '0x0000000000000000000000000729e2a4716d9f7dd17858d5d504426d228697f7', // not-a-key: public Relay id or calldata
              },
            ],
          },
        ],
        output: {
          chainId: 'bnb',
          payments: [
            {
              recipient: '0x2222222222222222222222222222222222222222',
              currency: '0x55d398326f99059ff775485246999027b3197955',
              minimumAmount: '52250000000000000000',
              expectedAmount: '52250000000000000000',
            },
          ],
          calls: [],
          deadline: 1798312912,
          extraData: '0x0000000000000000000000000729e2a4716d9f7dd17858d5d504426d228697f7', // not-a-key: public Relay id or calldata
        },
        fees: [],
      },
      paymentDetails: {
        chainId: 'robinhood',
        depository: '0x4cd00e387622c35bddb9b4c962c136462338bc31',
        currency: '0x0000000000000000000000000000000000000000',
        amount: '33815285386836164',
      },
    },
  },
};
