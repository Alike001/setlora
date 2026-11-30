// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import "../src/SetloraBatchV2.sol";

interface Vm {
    function expectRevert(bytes calldata) external;
    function expectRevert() external;
    function deal(address, uint256) external;
    function prank(address) external;
    function assume(bool) external;
}

contract TokenV2 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public calls;
    uint256 public failOn;

    function mint(address to, uint256 v) external { balanceOf[to] += v; }
    function approve(address s, uint256 v) external returns (bool) { allowance[msg.sender][s] = v; return true; }
    function setFail(uint256 n) external { failOn = n; }
    function transferFrom(address f, address t, uint256 v) external returns (bool) {
        if (++calls == failOn) return false;
        if (allowance[f][msg.sender] < v || balanceOf[f] < v) return false;
        allowance[f][msg.sender] -= v;
        balanceOf[f] -= v;
        balanceOf[t] += v;
        return true;
    }
}

contract NoReturnToken { function transferFrom(address, address, uint256) external {} }
contract Rejecter { receive() external payable { revert(); } }

contract Reentrant {
    SetloraBatchV2 immutable target;
    bool public blocked;
    constructor(SetloraBatchV2 t) { target = t; }
    receive() external payable {
        SetloraBatchV2.Payment[] memory p = new SetloraBatchV2.Payment[](1);
        p[0] = SetloraBatchV2.Payment("X", 1, address(0xB0B), 10_000);
        (bool ok, bytes memory data) =
            address(target).call{value: 10_000}(abi.encodeCall(target.settle, (address(0), p)));
        blocked = !ok && bytes4(data) == SetloraBatchV2.Reentered.selector;
    }
}

contract SetloraBatchV2Test {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    SetloraBatchV2 batch;
    TokenV2 token;
    bytes32 constant S = "ACME-2026-";

    function setUp() public {
        batch = new SetloraBatchV2();
        token = new TokenV2();
        token.mint(address(this), type(uint128).max);
        token.approve(address(batch), type(uint256).max);
        vm.deal(address(this), 1_000 ether);
    }

    function _to(uint256 i) internal pure returns (address) { return address(uint160(0x100000 + i)); }

    function _make(uint256 n, uint256 amount) internal pure returns (SetloraBatchV2.Payment[] memory p) {
        p = new SetloraBatchV2.Payment[](n);
        for (uint256 i; i < n; ++i) p[i] = SetloraBatchV2.Payment(S, i + 1, _to(i), amount);
    }

    function _invalid(uint256 i) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(SetloraBatchV2.InvalidInvoice.selector, i);
    }

    function testFuzzTokenBatchPaysEveryoneExactly(uint8 rawN, uint64 rawAmount) public {
        uint256 n = uint256(rawN) % 50 + 1;
        uint256 amount = uint256(rawAmount) + 1;
        uint256 beforeBal = token.balanceOf(address(this));
        batch.settle(address(token), _make(n, amount));
        for (uint256 i; i < n; ++i) {
            require(token.balanceOf(_to(i)) == amount && batch.isSettled(address(this), S, i + 1));
        }
        require(beforeBal - token.balanceOf(address(this)) == n * amount);
        require(token.balanceOf(address(batch)) == 0);
        require(!batch.isSettled(address(this), S, n + 1));
    }

    function testFuzzNativeBatchPaysEveryoneExactly(uint8 rawN, uint32 rawAmount) public {
        uint256 n = uint256(rawN) % 50 + 1;
        uint256 amount = (uint256(rawAmount) + 1) * 10_000;
        batch.settle{value: n * amount}(address(0), _make(n, amount));
        for (uint256 i; i < n; ++i) require(_to(i).balance == amount);
        require(address(batch).balance == 0);
    }

    function testFuzzInvoiceFlagsNeverCollide(bytes32 s1, uint256 n1, bytes32 s2, uint256 n2) public {
        vm.assume(n1 != 0 && n2 != 0 && (s1 != s2 || n1 != n2));
        SetloraBatchV2.Payment[] memory p = _make(1, 1);
        p[0].series = s1;
        p[0].number = n1;
        batch.settle(address(token), p);
        require(batch.isSettled(address(this), s1, n1) && !batch.isSettled(address(this), s2, n2));
    }

    function testFuzzAnyFailingTransferRollsBackAll(uint8 rawN, uint8 rawFail) public {
        uint256 n = uint256(rawN) % 50 + 1;
        uint256 f = uint256(rawFail) % n;
        token.setFail(f + 1);
        vm.expectRevert(abi.encodeWithSelector(SetloraBatchV2.TransferFailed.selector, f));
        batch.settle(address(token), _make(n, 5));
        for (uint256 i; i < n; ++i) {
            require(token.balanceOf(_to(i)) == 0 && !batch.isSettled(address(this), S, i + 1));
        }
        require(token.allowance(address(this), address(batch)) == type(uint256).max);
    }

    function testFuzzWrongNativeValueRejected(uint64 v) public {
        vm.assume(v != 20_000);
        vm.expectRevert(abi.encodeWithSelector(SetloraBatchV2.WrongValue.selector, 20_000, v));
        batch.settle{value: v}(address(0), _make(2, 10_000));
    }

    function testBatchSizeBounds() public {
        batch.settle(address(token), _make(50, 1));
        vm.expectRevert(abi.encodeWithSelector(SetloraBatchV2.InvalidBatch.selector));
        batch.settle(address(token), _make(51, 1));
        vm.expectRevert(abi.encodeWithSelector(SetloraBatchV2.InvalidBatch.selector));
        batch.settle(address(token), _make(0, 1));
    }

    function testReplayBlockedAcrossTokensAndWithinBatch() public {
        batch.settle(address(token), _make(1, 10_000));
        bytes memory err = abi.encodeWithSelector(SetloraBatchV2.AlreadySettled.selector, 0);
        vm.expectRevert(err);
        batch.settle{value: 10_000}(address(0), _make(1, 10_000));
        // Different recipient and amount must not unlock the same invoice ID.
        SetloraBatchV2.Payment[] memory p = _make(1, 99);
        p[0].recipient = _to(77);
        vm.expectRevert(err);
        batch.settle(address(token), p);
        SetloraBatchV2.Payment[] memory d = _make(2, 1);
        d[0].number = 8;
        d[1].number = 8;
        vm.expectRevert(abi.encodeWithSelector(SetloraBatchV2.AlreadySettled.selector, 1));
        batch.settle(address(token), d);
        require(!batch.isSettled(address(this), S, 8));
    }

    function testPayersAreIndependent() public {
        batch.settle(address(token), _make(1, 1));
        address other = address(0xCAFE);
        vm.deal(other, 1 ether);
        vm.prank(other);
        batch.settle{value: 10_000}(address(0), _make(1, 10_000));
        require(batch.isSettled(other, S, 1));
    }

    function testInvalidInvoices() public {
        address[4] memory bad = [address(0), address(batch), address(this), address(token)];
        for (uint256 i; i < 4; ++i) {
            SetloraBatchV2.Payment[] memory p = _make(2, 1);
            p[1].recipient = bad[i];
            vm.expectRevert(_invalid(1));
            batch.settle(address(token), p);
        }
        vm.expectRevert(_invalid(0));
        batch.settle(address(token), _make(1, 0));
        SetloraBatchV2.Payment[] memory z = _make(1, 1);
        z[0].number = 0;
        vm.expectRevert(_invalid(0));
        batch.settle(address(token), z);
        vm.expectRevert(_invalid(0));
        batch.settle{value: 10_001}(address(0), _make(1, 10_001));
    }

    function testTotalOverflowReverts() public {
        vm.expectRevert();
        batch.settle(address(token), _make(2, type(uint256).max));
    }

    function testNativeRejectingRecipientRollsBackAll() public {
        SetloraBatchV2.Payment[] memory p = _make(2, 10_000);
        p[1].recipient = address(new Rejecter());
        vm.expectRevert(abi.encodeWithSelector(SetloraBatchV2.TransferFailed.selector, 1));
        batch.settle{value: 20_000}(address(0), p);
        require(_to(0).balance == 0 && !batch.isSettled(address(this), S, 1));
    }

    function testNativeReentryBlocked() public {
        Reentrant r = new Reentrant(batch);
        vm.deal(address(r), 1 ether);
        SetloraBatchV2.Payment[] memory p = _make(1, 10_000);
        p[0].recipient = address(r);
        batch.settle{value: 10_000}(address(0), p);
        require(r.blocked());
        // The guard must be released afterwards.
        batch.settle(address(token), _shift(_make(1, 1)));
    }

    function _shift(SetloraBatchV2.Payment[] memory p) internal pure returns (SetloraBatchV2.Payment[] memory) {
        p[0].number = 500;
        return p;
    }

    function testValueWithTokenBatchRejected() public {
        vm.expectRevert(abi.encodeWithSelector(SetloraBatchV2.WrongValue.selector, 0, 1));
        batch.settle{value: 1}(address(token), _make(1, 1));
    }

    function testNonContractAndNoReturnTokensRejected() public {
        vm.expectRevert();
        batch.settle(address(0xDEAD), _make(1, 1));
        NoReturnToken t = new NoReturnToken();
        vm.expectRevert();
        batch.settle(address(t), _make(1, 1));
    }

    function testPlainTransferToContractRejected() public {
        (bool ok,) = address(batch).call{value: 1}("");
        require(!ok);
    }
}
