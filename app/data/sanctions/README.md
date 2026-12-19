# Screening data

- `sdn-evm.json`: snapshot of the EVM-form digital currency addresses on the OFAC SDN list (source:
  https://www.treasury.gov/ofac/downloads/sdn.xml). Seeds the Redis set when it is empty so screening never runs empty;
  the worker refreshes from the official source every 24 h.
- `exploit.json`: hand-kept exploit addresses, starts empty. Add a lowercase `0x...` address to `addresses`, commit, deploy.
