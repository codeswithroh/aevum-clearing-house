// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC721URIStorage} from "@openzeppelin/contracts/token/ERC721/extensions/ERC721URIStorage.sol";

/// @title AgentIdentityRegistry
/// @notice Minimal ERC-8004 Identity Registry: every agent is an ERC-721 token whose URI points to its
///         agent card (registration file). Exposes the ERC-8004 `register` overloads, on-chain metadata
///         and the `Registered` / `MetadataSet` events. ACH only needs `ownerOf(agentId)` from it, so
///         any ERC-8004 registry (they are all ERC-721) can be plugged into the ClearingHouse instead.
contract AgentIdentityRegistry is ERC721URIStorage {
    struct MetadataEntry {
        string key;
        bytes value;
    }

    uint256 public totalAgents;
    mapping(uint256 agentId => mapping(string key => bytes value)) private _metadata;

    event Registered(uint256 indexed agentId, string tokenURI, address indexed owner);
    event MetadataSet(uint256 indexed agentId, string indexed indexedKey, string key, bytes value);

    error NotAgentOwner(uint256 agentId);

    constructor() ERC721("ERC-8004 Agent Identity (ACH)", "AGENT") {}

    function register(string calldata tokenURI_, MetadataEntry[] calldata metadata)
        external
        returns (uint256 agentId)
    {
        agentId = _register(tokenURI_);
        for (uint256 i; i < metadata.length; ++i) {
            _setMetadata(agentId, metadata[i].key, metadata[i].value);
        }
    }

    function register(string calldata tokenURI_) external returns (uint256) {
        return _register(tokenURI_);
    }

    function register() external returns (uint256) {
        return _register("");
    }

    function setAgentURI(uint256 agentId, string calldata tokenURI_) external {
        if (ownerOf(agentId) != msg.sender) revert NotAgentOwner(agentId);
        _setTokenURI(agentId, tokenURI_);
    }

    function setMetadata(uint256 agentId, string calldata key, bytes calldata value) external {
        if (ownerOf(agentId) != msg.sender) revert NotAgentOwner(agentId);
        _setMetadata(agentId, key, value);
    }

    function getMetadata(uint256 agentId, string calldata key) external view returns (bytes memory) {
        return _metadata[agentId][key];
    }

    function _register(string memory tokenURI_) private returns (uint256 agentId) {
        agentId = ++totalAgents;
        _safeMint(msg.sender, agentId);
        if (bytes(tokenURI_).length != 0) _setTokenURI(agentId, tokenURI_);
        emit Registered(agentId, tokenURI_, msg.sender);
    }

    function _setMetadata(uint256 agentId, string memory key, bytes memory value) private {
        _metadata[agentId][key] = value;
        emit MetadataSet(agentId, key, key, value);
    }
}
