// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// Tiny string helpers used to serve ENS text records straight from contract state.
library LibStr {
    bytes16 private constant HEX = "0123456789abcdef";

    function toString(uint256 v) internal pure returns (string memory) {
        if (v == 0) return "0";
        uint256 len;
        for (uint256 t = v; t != 0; t /= 10) len++;
        bytes memory b = new bytes(len);
        while (v != 0) {
            b[--len] = bytes1(uint8(48 + (v % 10)));
            v /= 10;
        }
        return string(b);
    }

    function toHex(address a) internal pure returns (string memory) {
        return toHex(abi.encodePacked(a));
    }

    function toHex(bytes32 x) internal pure returns (string memory) {
        return toHex(abi.encodePacked(x));
    }

    function toHex(bytes memory data) internal pure returns (string memory) {
        bytes memory out = new bytes(2 + data.length * 2);
        out[0] = "0";
        out[1] = "x";
        for (uint256 i; i < data.length; i++) {
            out[2 + i * 2] = HEX[uint8(data[i]) >> 4];
            out[3 + i * 2] = HEX[uint8(data[i]) & 0x0f];
        }
        return string(out);
    }

    /// Parses an unsigned decimal string. Reverts on any non-digit.
    function parseUint(string memory s) internal pure returns (uint256 v) {
        bytes memory b = bytes(s);
        require(b.length > 0 && b.length < 78, "LibStr: empty");
        for (uint256 i; i < b.length; i++) {
            uint8 c = uint8(b[i]);
            require(c >= 48 && c <= 57, "LibStr: not a digit");
            v = v * 10 + (c - 48);
        }
    }

    function eq(string memory a, string memory b) internal pure returns (bool) {
        return keccak256(bytes(a)) == keccak256(bytes(b));
    }
}
