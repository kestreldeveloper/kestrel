// Live Relay EXACT_OUTPUT quote, 2026-12-19: 52.25 USDT on BNB Chain paid from USDG on Robinhood Chain.
// Buyer 0x1111..., invoice address 0x2222... (stand-ins). Every 32-byte value is a public Relay id or calldata.
export default {
  requestId: '0x1797705354fd235ae683a09d613c73a5ace4263ea9f9c59ccec90adc9628fde8', // not-a-key: public Relay id or calldata
  steps: [
    {
      id: 'approve',
      action: 'Confirm transaction in your wallet',
      kind: 'transaction',
      items: [
        {
          status: 'incomplete',
          data: {
            from: '0x1111111111111111111111111111111111111111',
            to: '0x5fc5360d0400a0fd4f2af552add042d716f1d168',
            data: '0x095ea7b30000000000000000000000004cd00e387622c35bddb9b4c962c136462338bc3100000000000000000000000000000000000000000000000000000000031dec21', // not-a-key: public Relay id or calldata
            value: '0',
            chainId: 4663,
            gas: '77094',
            maxFeePerGas: '28000000',
            maxPriorityFeePerGas: '0',
          },
        },
      ],
      requestId: '0x1797705354fd235ae683a09d613c73a5ace4263ea9f9c59ccec90adc9628fde8', // not-a-key: public Relay id or calldata
    },
    {
      id: 'deposit',
      action: 'Confirm transaction in your wallet',
      kind: 'transaction',
      items: [
        {
          status: 'incomplete',
          data: {
            from: '0x1111111111111111111111111111111111111111',
            to: '0x4cd00e387622c35bddb9b4c962c136462338bc31',
            data: '0xe801795200000000000000000000000011111111111111111111111111111111111111110000000000000000000000005fc5360d0400a0fd4f2af552add042d716f1d16800000000000000000000000000000000000000000000000000000000031dec21e1b2ff096dfd4e2bd63e1fd3c41901941111b9a96c3baca678b6a222ff945c2b', // not-a-key: public Relay id or calldata
            value: '0',
            chainId: 4663,
            gas: '81477',
            maxFeePerGas: '28000000',
            maxPriorityFeePerGas: '0',
          },
          check: {
            endpoint:
              '/intents/status?requestId=0x1797705354fd235ae683a09d613c73a5ace4263ea9f9c59ccec90adc9628fde8', // not-a-key: public Relay id or calldata
            method: 'GET',
          },
        },
      ],
      requestId: '0x1797705354fd235ae683a09d613c73a5ace4263ea9f9c59ccec90adc9628fde8', // not-a-key: public Relay id or calldata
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
      amount: '2281356000000',
      amountFormatted: '0.000002281356',
      amountUsd: '0.003510',
      minimumAmount: '2281356000000',
    },
    relayer: {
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
      amount: '68201',
      amountFormatted: '0.068201',
      amountUsd: '0.068190',
      minimumAmount: '68201',
    },
    relayerGas: {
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
      amount: '1209',
      amountFormatted: '0.001209',
      amountUsd: '0.001209',
      minimumAmount: '1209',
    },
    relayerService: {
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
      amount: '66992',
      amountFormatted: '0.066992',
      amountUsd: '0.066982',
      minimumAmount: '66992',
    },
    app: {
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
      amount: '0',
      amountFormatted: '0.0',
      amountUsd: '0',
      minimumAmount: '0',
    },
    subsidized: {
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
        address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168',
        symbol: 'USDG',
        name: 'Global Dollar',
        decimals: 6,
        metadata: {
          logoURI: 'https://assets.coingecko.com/coins/images/51281/standard/GDN_USDG_Token_200x200.png',
          verified: true,
        },
      },
      amount: '52292641',
      amountFormatted: '52.292641',
      amountUsd: '52.284483',
      minimumAmount: '52292641',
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
      amountUsd: '52.208305',
      minimumAmount: '52250000000000000000',
    },
    refundCurrency: {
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
      amount: '52292641',
      amountFormatted: '52.292641',
      amountUsd: '52.284483',
      minimumAmount: '52292641',
    },
    totalImpact: {
      usd: '-0.076178',
      percent: '-0.15',
    },
    swapImpact: {
      usd: '-0.007988',
      percent: '-0.02',
    },
    expandedPriceImpact: {
      swap: {
        usd: '-0.049750',
      },
      execution: {
        usd: '-0.021208',
      },
      relay: {
        usd: '-0.00522',
      },
      app: {
        usd: '0',
      },
      sponsored: {
        usd: '0',
      },
    },
    rate: '0.999184569775315',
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
            address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168',
            symbol: 'USDG',
            name: 'Global Dollar',
            decimals: 6,
            metadata: {
              logoURI: 'https://assets.coingecko.com/coins/images/51281/standard/GDN_USDG_Token_200x200.png',
              verified: true,
            },
          },
          amount: '52292641',
          amountFormatted: '52.292641',
          amountUsd: '52.284483',
          minimumAmount: '52292641',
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
          amount: '52292641',
          amountFormatted: '52.292641',
          amountUsd: '52.284483',
          minimumAmount: '52292641',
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
          amountUsd: '52.208305',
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
          amountUsd: '52.208305',
          minimumAmount: '52250000000000000000',
        },
        router: 'relay',
      },
    },
  },
  protocol: {
    v2: {
      orderId: '0xe1b2ff096dfd4e2bd63e1fd3c41901941111b9a96c3baca678b6a222ff945c2b', // not-a-key: public Relay id or calldata
      hubType: 'onchain',
      orderData: {
        version: 'v1',
        solverChainId: 'base',
        solver: '0xf70da97812cb96acdf810712aa562db8dfa3dbef',
        salt: '0xb7c7b92ec24564aaacd59009ef83d70997570e6f1f91c09e2292d88969b38fb0', // not-a-key: public Relay id or calldata
        inputs: [
          {
            payment: {
              chainId: 'robinhood',
              currency: '0x5fc5360d0400a0fd4f2af552add042d716f1d168',
              amount: '52292641',
              weight: '1',
            },
            refunds: [
              {
                chainId: 'robinhood',
                recipient: '0x1111111111111111111111111111111111111111',
                currency: '0x5fc5360d0400a0fd4f2af552add042d716f1d168',
                minimumAmount: '0',
                deadline: 1798310154,
                extraData: '0x0000000000000000000000000729e2a4716d9f7dd17858d5d504426d228697f7', // not-a-key: public Relay id or calldata
              },
              {
                chainId: 'bnb',
                recipient: '0x2222222222222222222222222222222222222222',
                currency: '0x55d398326f99059ff775485246999027b3197955',
                minimumAmount: '0',
                deadline: 1798310154,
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
          deadline: 1798310154,
          extraData: '0x0000000000000000000000000729e2a4716d9f7dd17858d5d504426d228697f7', // not-a-key: public Relay id or calldata
        },
        fees: [],
      },
      paymentDetails: {
        chainId: 'robinhood',
        depository: '0x4cd00e387622c35bddb9b4c962c136462338bc31',
        currency: '0x5fc5360d0400a0fd4f2af552add042d716f1d168',
        amount: '52292641',
      },
    },
  },
};
