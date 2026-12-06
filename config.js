// NameStake — site configuration (devnet).
// The seeded market titles are display labels only; everything that
// matters (shortlist, stakes, deadline, status) lives on-chain.
window.NAMESTAKE_CONFIG = {
  programId: "9GViqagh1sy9hq6oUe6XMY8S6LJLFT9muH3gCdMEDAoY",
  rpc: "https://api.devnet.solana.com",
  cluster: "devnet",
  seededMarkets: [
    {
      address: "JBBPQors2pmVnhyCF5wbibzyBA8U3TkVbLeDrLYahBU",
      title: "A founder names her parcel-delivery startup",
    },
    {
      address: "5areh2erQjcthfoxR1uuE1W5EotiT7kQiwWmxXxHVFuk",
      title: "An indie band names its second album",
    },
    {
      address: "8coZBB4qCbCGqLa2zJ2UCgAVtobapgz42Ku5ANMZW34E",
      title: "A coffee stall names its new drink",
    },
  ],
};
