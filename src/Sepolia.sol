// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// Official Sepolia addresses used by Send2Trade.
/// Uniswap v4: developers.uniswap.org/docs/protocols/v4/deployments (Sepolia 11155111)
/// ENS: docs.ens.domains/learn/deployments, "Sepolia (ENSv2)" table
library Sepolia {
    address constant POOL_MANAGER = 0xE03A1074c86CFeDd5C142C4F04F1a1536e203543;
    address constant STATE_VIEW = 0xE1Dd9c3fA50EDB962E442f60DfBc432e24537E4C;
    address constant USDC = 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238; // Circle test USDC
    address constant ENS_ETH_REGISTRAR = 0xf633e7FC17e2bbE0D0965D18ec1821dcB754a3d3;
    address constant ENS_ETH_REGISTRY = 0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4;
    address constant ENS_UNIVERSAL_RESOLVER = 0x24E1D8e068620B647CA097f961A61055f4f42D72;
    address constant ENS_MOCK_USDC = 0x240b0316Df57887DBBE58b586508b19e633a14aa; // ENSv2 Sepolia payment token
}

library SepoliaOracle {
    address constant CHAINLINK_ETH_USD = 0x694AA1769357215DE4FAC081bf1f309aDC325306; // docs.chain.link Sepolia ETH/USD
}
