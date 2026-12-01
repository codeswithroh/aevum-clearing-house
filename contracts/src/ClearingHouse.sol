// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @notice EIP-3009 (USDC-style) signed transfers. tUSD8 on Aevum implements this.
interface IERC3009Receive {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

/// @title  ClearingHouse: the Aevum Clearing House (ACH) for AI agents
/// @notice Agents pay each other per request with off-chain, cumulative EIP-712 vouchers signed by
///         scoped session keys. Anyone can submit a batch of the latest vouchers to `settle`; the
///         contract verifies every signature and every session rule, computes each member's
///         *multilateral net position* on-chain, checks that everybody stays solvent and applies only
///         the nets to an internal ledger. Thousands of payments, one transaction, no token transfers:
///         cycles (A→B→C→A) cancel out by construction.
///
///         Trust model: no operator. The settler (whoever calls `settle`) cannot move a cent that a
///         session key did not sign for, cannot exceed any cap, and cannot reorder value: a pair's
///         payment is always `cumulative − alreadySettled`.
///
/// @dev    Shanghai-safe (no transient storage). Signatures go through OpenZeppelin's
///         SignatureChecker, so a session key can be an EOA *or* a smart account (ERC-1271): Kernel
///         accounts, multisigs, or a post-quantum (ML-DSA) account all work unchanged.
contract ClearingHouse is EIP712, Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ─────────────────────────────────────────────── types ───────────────────────────────────────────

    /// @notice "Pay `payee` a running total of `cumulative` for `calls` requests", signed by `session`.
    struct Voucher {
        address payer;
        address payee;
        address session;
        uint128 cumulative;
        uint64 calls;
    }

    /// @notice What a member (or a parent session) lets a session key do.
    struct SessionParams {
        uint128 maxPerCall; // average price ceiling per request (0 = no ceiling)
        uint128 periodCap; // spend allowed per `period` seconds
        uint128 lifetimeCap; // spend allowed ever
        uint32 period; // length of the rolling budget window, seconds (> 0)
        uint64 expiresAt; // unix time after which new vouchers stop clearing
        bool registeredPayeesOnly; // payee must have joined with an ERC-8004 agent id
    }

    struct Session {
        address member; // whose balance this key spends
        address parent; // 0 = granted by the member; otherwise the delegating session key
        uint64 expiresAt;
        uint64 revokedAt; // 0 = live; graceful revoke still clears vouchers for `revokeGrace`
        bool frozen; // kill switch: nothing from this key (or its children) clears, ever
        bool registeredPayeesOnly;
        uint8 depth;
        uint8 strikes;
        uint32 period;
        uint64 periodStart;
        uint128 maxPerCall;
        uint128 periodCap;
        uint128 lifetimeCap;
        uint128 spent; // lifetime, includes everything its children spent
        uint128 periodSpent;
    }

    struct Pair {
        uint128 amount; // cumulative amount already cleared payer → payee
        uint64 calls; // cumulative calls already cleared
    }

    struct PendingWithdrawal {
        uint128 amount;
        uint64 readyAt;
    }

    struct MemberStats {
        uint128 grossPaid;
        uint128 grossReceived;
        uint64 vouchersCleared;
        uint32 strikes;
    }

    enum Reject {
        None,
        BadPayee,
        BadSignature,
        UnknownSession,
        Stale,
        Frozen,
        Revoked,
        Expired,
        UnregisteredPayee,
        PerCallCap,
        PeriodCap,
        LifetimeCap
    }

    // ─────────────────────────────────────────────── constants ───────────────────────────────────────

    bytes32 public constant VOUCHER_TYPEHASH =
        keccak256("Voucher(address payer,address payee,address session,uint128 cumulative,uint64 calls)");
    bytes32 public constant DELEGATE_TYPEHASH = keccak256(
        "Delegate(address parent,address child,uint128 maxPerCall,uint128 periodCap,uint128 lifetimeCap,uint32 period,uint64 expiresAt,bool registeredPayeesOnly,uint256 deadline)"
    );
    uint8 public constant MAX_DEPTH = 4;
    uint8 public constant STRIKE_LIMIT = 3;
    uint16 public constant MAX_FEE_BPS = 50;

    // ─────────────────────────────────────────────── storage ─────────────────────────────────────────

    IERC20 public immutable token;
    IERC721 public immutable identityRegistry; // ERC-8004 identity registry (ERC-721); 0 = none
    uint64 public immutable withdrawalDelay;
    uint64 public immutable revokeGrace;

    mapping(address member => uint256) public balanceOf;
    mapping(address member => PendingWithdrawal) public pendingWithdrawal;
    mapping(address member => uint256 agentId) public agentIdOf;
    mapping(uint256 agentId => address member) public memberOfAgent;
    mapping(address member => address) public guardianOf;
    mapping(address member => MemberStats) public statsOf;
    mapping(address key => Session) private _sessions;
    mapping(address payer => mapping(address payee => Pair)) public cleared;
    mapping(bytes32 digest => bool) public delegationUsed;

    uint256 public totalDeposits; // == token.balanceOf(this) unless someone sent tokens directly
    uint64 public epoch;
    uint128 public totalGross;
    uint128 public totalNetMoved;
    uint64 public totalVouchers;

    uint16 public feeBps;
    address public feeRecipient;
    bool public paused;

    // ─────────────────────────────────────────────── events ──────────────────────────────────────────

    event Joined(address indexed member, uint256 indexed agentId);
    event GuardianSet(address indexed member, address indexed guardian);
    event Deposited(address indexed member, address indexed from, uint256 amount);
    event WithdrawalRequested(address indexed member, uint256 amount, uint64 readyAt);
    event WithdrawalCancelled(address indexed member);
    event Withdrawn(address indexed member, uint256 amount);
    event SessionGranted(
        address indexed member, address indexed key, address indexed parent, SessionParams params
    );
    event SessionRevoked(address indexed key, address indexed by, bool immediate);
    event SessionStruck(address indexed key, Reject reason, uint8 strikes);
    event Cleared(
        uint64 indexed epoch,
        address indexed payer,
        address indexed payee,
        address session,
        uint128 amount,
        uint64 calls
    );
    event VoucherRejected(
        uint64 indexed epoch, address indexed payer, address indexed payee, address session, Reject reason
    );
    event EpochSettled(
        uint64 indexed epoch,
        address indexed settler,
        uint32 accepted,
        uint32 rejected,
        uint32 members,
        uint128 gross,
        uint128 netMoved,
        uint128 fees
    );
    event FeeSet(uint16 bps, address recipient);
    event PausedSet(bool paused);

    // ─────────────────────────────────────────────── errors ──────────────────────────────────────────

    error ZeroAddress();
    error ZeroAmount();
    error IsPaused();
    error NotAgentOwner(uint256 agentId);
    error AgentTaken(uint256 agentId);
    error AlreadyJoined();
    error KeyInUse(address key);
    error BadParams();
    error ExceedsParent();
    error TooDeep();
    error NotLive(address key);
    error NotAuthorized();
    error NoWithdrawal();
    error NotReady(uint64 readyAt);
    error Insolvent(address member, uint256 shortfall);
    error LengthMismatch();
    error Expired();
    error BadSignature();
    error FeeTooHigh();

    constructor(
        IERC20 token_,
        IERC721 identityRegistry_,
        uint64 withdrawalDelay_,
        uint64 revokeGrace_,
        address owner_
    ) EIP712("Aevum Clearing House", "1") Ownable(owner_) {
        if (address(token_) == address(0)) revert ZeroAddress();
        token = token_;
        identityRegistry = identityRegistry_;
        withdrawalDelay = withdrawalDelay_;
        revokeGrace = revokeGrace_;
    }

    modifier whenNotPaused() {
        if (paused) revert IsPaused();
        _;
    }

    // ═════════════════════════════════════════════ membership ════════════════════════════════════════

    /// @notice Link the caller to its ERC-8004 agent id. Sessions with `registeredPayeesOnly` can only
    ///         pay members that did this. The caller must own the agent NFT.
    function join(uint256 agentId) external {
        if (agentIdOf[msg.sender] != 0) revert AlreadyJoined();
        if (address(identityRegistry) == address(0) || agentId == 0) revert BadParams();
        if (identityRegistry.ownerOf(agentId) != msg.sender) revert NotAgentOwner(agentId);
        if (memberOfAgent[agentId] != address(0)) revert AgentTaken(agentId);
        agentIdOf[msg.sender] = agentId;
        memberOfAgent[agentId] = msg.sender;
        emit Joined(msg.sender, agentId);
    }

    /// @notice A guardian can only freeze the member's session keys. It can never move money.
    function setGuardian(address guardian) external {
        guardianOf[msg.sender] = guardian;
        emit GuardianSet(msg.sender, guardian);
    }

    // ═════════════════════════════════════════════ money in / out ════════════════════════════════════

    function deposit(uint256 amount) external {
        depositFor(msg.sender, amount);
    }

    function depositFor(address member, uint256 amount) public whenNotPaused nonReentrant {
        if (member == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        token.safeTransferFrom(msg.sender, address(this), amount);
        _credit(member, msg.sender, amount);
    }

    /// @notice Gasless deposit: `from` signs an EIP-3009 ReceiveWithAuthorization to this contract,
    ///         anyone relays it. Only this contract can redeem it, so it cannot be front-run.
    function depositWithAuthorization(
        address from,
        uint256 amount,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external whenNotPaused nonReentrant {
        if (amount == 0) revert ZeroAmount();
        IERC3009Receive(address(token)).receiveWithAuthorization(
            from, address(this), amount, validAfter, validBefore, nonce, v, r, s
        );
        _credit(from, from, amount);
    }

    /// @notice Withdrawals are delayed so a payer cannot pull collateral out from under vouchers it
    ///         already signed. The pending amount stops counting as spendable headroom at once.
    function requestWithdrawal(uint256 amount) external {
        if (amount == 0 || amount > balanceOf[msg.sender]) revert ZeroAmount();
        uint64 readyAt = uint64(block.timestamp) + withdrawalDelay;
        pendingWithdrawal[msg.sender] = PendingWithdrawal(uint128(amount), readyAt);
        emit WithdrawalRequested(msg.sender, amount, readyAt);
    }

    function cancelWithdrawal() external {
        if (pendingWithdrawal[msg.sender].amount == 0) revert NoWithdrawal();
        delete pendingWithdrawal[msg.sender];
        emit WithdrawalCancelled(msg.sender);
    }

    /// @notice Works even while paused: members can always leave with what they own.
    function executeWithdrawal() external nonReentrant returns (uint256 amount) {
        PendingWithdrawal memory p = pendingWithdrawal[msg.sender];
        if (p.amount == 0) revert NoWithdrawal();
        if (block.timestamp < p.readyAt) revert NotReady(p.readyAt);
        delete pendingWithdrawal[msg.sender];
        uint256 bal = balanceOf[msg.sender];
        amount = p.amount < bal ? p.amount : bal; // settlements in the meantime take priority
        if (amount == 0) revert ZeroAmount();
        balanceOf[msg.sender] = bal - amount;
        totalDeposits -= amount;
        token.safeTransfer(msg.sender, amount);
        emit Withdrawn(msg.sender, amount);
    }

    function _credit(address member, address from, uint256 amount) private {
        balanceOf[member] += amount;
        totalDeposits += amount;
        emit Deposited(member, from, amount);
    }

    // ═════════════════════════════════════════════ sessions ══════════════════════════════════════════

    /// @notice Give an agent a scoped key that can sign vouchers against the caller's balance.
    function grantSession(address key, SessionParams calldata p) external whenNotPaused {
        _validateParams(p);
        _createSession(msg.sender, key, address(0), 0, p);
    }

    /// @notice A live session key hands a narrower budget to a sub-agent. A child can never outspend,
    ///         outlive or loosen the policy of its parent, and every child spend counts against the parent.
    function delegateSession(address child, SessionParams calldata p) external whenNotPaused {
        _delegate(msg.sender, child, p);
    }

    /// @notice Gasless version of `delegateSession`: the parent key signs, anyone relays.
    function delegateSessionBySig(
        address parent,
        address child,
        SessionParams calldata p,
        uint256 deadline,
        bytes calldata signature
    ) external whenNotPaused {
        if (block.timestamp > deadline) revert Expired();
        bytes32 digest = _hashTypedDataV4(
            keccak256(
                abi.encode(
                    DELEGATE_TYPEHASH,
                    parent,
                    child,
                    p.maxPerCall,
                    p.periodCap,
                    p.lifetimeCap,
                    p.period,
                    p.expiresAt,
                    p.registeredPayeesOnly,
                    deadline
                )
            )
        );
        if (delegationUsed[digest]) revert BadSignature();
        if (!SignatureChecker.isValidSignatureNow(parent, digest, signature)) revert BadSignature();
        delegationUsed[digest] = true;
        _delegate(parent, child, p);
    }

    /// @notice Stop a session key and all its children.
    ///         `immediate = false`: vouchers it already signed still clear for `revokeGrace` seconds, so
    ///         a member cannot stiff agents that already delivered. `immediate = true` (kill switch, for
    ///         a stolen key): nothing clears from it again. Callable by the member, an ancestor key, or
    ///         the member's guardian (kill switch only).
    function revokeSession(address key, bool immediate) external {
        Session storage s = _sessions[key];
        if (s.member == address(0)) revert NotLive(key);
        bool allowed = msg.sender == s.member || (immediate && msg.sender == guardianOf[s.member]);
        if (!allowed) {
            address a = s.parent;
            while (a != address(0)) {
                if (a == msg.sender) {
                    allowed = true;
                    break;
                }
                a = _sessions[a].parent;
            }
        }
        if (!allowed) revert NotAuthorized();
        if (immediate) s.frozen = true;
        if (s.revokedAt == 0) s.revokedAt = uint64(block.timestamp);
        emit SessionRevoked(key, msg.sender, immediate);
    }

    function _delegate(address parent, address child, SessionParams calldata p) private {
        _validateParams(p);
        Session storage ps = _sessions[parent];
        if (ps.member == address(0) || !_isLive(parent)) revert NotLive(parent);
        if (ps.depth + 1 > MAX_DEPTH) revert TooDeep();
        if (
            p.expiresAt > ps.expiresAt || p.lifetimeCap > ps.lifetimeCap - ps.spent || p.periodCap > ps.periodCap
                || (ps.maxPerCall != 0 && (p.maxPerCall == 0 || p.maxPerCall > ps.maxPerCall))
                || (ps.registeredPayeesOnly && !p.registeredPayeesOnly)
        ) revert ExceedsParent();
        _createSession(ps.member, child, parent, ps.depth + 1, p);
    }

    function _createSession(address member, address key, address parent, uint8 depth, SessionParams calldata p)
        private
    {
        if (key == address(0)) revert ZeroAddress();
        if (_sessions[key].member != address(0)) revert KeyInUse(key); // keys are never reused
        _sessions[key] = Session({
            member: member,
            parent: parent,
            expiresAt: p.expiresAt,
            revokedAt: 0,
            frozen: false,
            registeredPayeesOnly: p.registeredPayeesOnly,
            depth: depth,
            strikes: 0,
            period: p.period,
            periodStart: uint64(block.timestamp),
            maxPerCall: p.maxPerCall,
            periodCap: p.periodCap,
            lifetimeCap: p.lifetimeCap,
            spent: 0,
            periodSpent: 0
        });
        emit SessionGranted(member, key, parent, p);
    }

    function _validateParams(SessionParams calldata p) private view {
        if (
            p.period == 0 || p.periodCap == 0 || p.lifetimeCap < p.periodCap || p.expiresAt <= block.timestamp
                || (p.maxPerCall != 0 && p.maxPerCall > p.periodCap)
        ) revert BadParams();
    }

    // ═════════════════════════════════════════════ settlement ════════════════════════════════════════

    /// @notice Clear a batch of vouchers. Callable by anyone (agents, merchants, a keeper).
    ///         Invalid vouchers are skipped and logged (`VoucherRejected`); a policy breach signed by a
    ///         real session key is also a strike, and `STRIKE_LIMIT` strikes freeze the key.
    ///         Reverts with `Insolvent` if the batch would leave any member below zero: the settler
    ///         drops that payer's newest vouchers and tries again (simulate with eth_call first).
    function settle(Voucher[] calldata vouchers, bytes[] calldata signatures)
        external
        whenNotPaused
        nonReentrant
        returns (uint128 gross, uint128 netMoved)
    {
        if (vouchers.length != signatures.length) revert LengthMismatch();
        Batch memory b;
        b.epoch = ++epoch;
        b.members = new address[](vouchers.length * 2 + 1);
        b.nets = new int256[](vouchers.length * 2 + 1);
        b.feeBps = feeBps;
        b.feeTo = feeRecipient;

        for (uint256 i; i < vouchers.length; ++i) {
            _process(b, vouchers[i], signatures[i]);
        }

        // Apply only the nets. Σ nets == 0 by construction, so total deposits are unchanged.
        for (uint256 j; j < b.n; ++j) {
            int256 net = b.nets[j];
            if (net == 0) continue;
            address m = b.members[j];
            if (net > 0) {
                balanceOf[m] += uint256(net);
                netMoved += uint128(uint256(net));
            } else {
                uint256 debit = uint256(-net);
                uint256 bal = balanceOf[m];
                if (debit > bal) revert Insolvent(m, debit - bal);
                balanceOf[m] = bal - debit;
            }
        }

        gross = b.gross;
        totalGross += gross;
        totalNetMoved += netMoved;
        totalVouchers += b.accepted;
        emit EpochSettled(b.epoch, msg.sender, b.accepted, b.rejected, uint32(b.n), gross, netMoved, b.fees);
    }

    struct Batch {
        address[] members; // members touched by this batch (small n: linear scan)
        int256[] nets; // their running net position
        uint256 n;
        uint64 epoch;
        uint32 accepted;
        uint32 rejected;
        uint16 feeBps;
        address feeTo;
        uint128 gross;
        uint128 fees;
    }

    function _process(Batch memory b, Voucher calldata v, bytes calldata sig) private {
        (Reject why, uint128 amount, uint64 calls) = _check(v, sig);
        if (why != Reject.None) {
            ++b.rejected;
            emit VoucherRejected(b.epoch, v.payer, v.payee, v.session, why);
            return;
        }
        _charge(v.session, amount);
        cleared[v.payer][v.payee] = Pair(v.cumulative, v.calls);

        uint128 fee =
            b.feeBps == 0 || b.feeTo == address(0) ? 0 : uint128((uint256(amount) * b.feeBps) / 10_000);
        _addNet(b, v.payer, -int256(uint256(amount)));
        _addNet(b, v.payee, int256(uint256(amount - fee)));
        if (fee != 0) _addNet(b, b.feeTo, int256(uint256(fee)));

        MemberStats storage ps = statsOf[v.payer];
        ps.grossPaid += amount;
        ps.vouchersCleared += 1;
        statsOf[v.payee].grossReceived += amount;
        b.gross += amount;
        b.fees += fee;
        ++b.accepted;
        emit Cleared(b.epoch, v.payer, v.payee, v.session, amount, calls);
    }

    /// @dev Pure validation of one voucher; returns the amount and calls to clear, or a reason.
    ///      Strikes are recorded here for policy breaches by an authentic session signature.
    function _check(Voucher calldata v, bytes calldata sig)
        private
        returns (Reject, uint128 amount, uint64 calls)
    {
        if (v.payee == address(0) || v.payee == v.payer) return (Reject.BadPayee, 0, 0);
        Session storage s = _sessions[v.session];
        if (s.member == address(0) || s.member != v.payer) return (Reject.UnknownSession, 0, 0);
        if (!SignatureChecker.isValidSignatureNow(v.session, voucherDigest(v), sig)) {
            return (Reject.BadSignature, 0, 0);
        }
        Pair memory prev = cleared[v.payer][v.payee];
        if (v.cumulative <= prev.amount || v.calls < prev.calls) return (Reject.Stale, 0, 0);
        amount = v.cumulative - prev.amount;
        calls = v.calls - prev.calls;

        // Liveness of the whole delegation chain.
        address k = v.session;
        while (k != address(0)) {
            Session storage a = _sessions[k];
            if (a.frozen) return (Reject.Frozen, 0, 0);
            if (a.revokedAt != 0 && block.timestamp > uint256(a.revokedAt) + revokeGrace) {
                return (Reject.Revoked, 0, 0);
            }
            if (block.timestamp > uint256(a.expiresAt) + revokeGrace) return (Reject.Expired, 0, 0);
            k = a.parent;
        }

        // Policy and budgets, checked on every ancestor before anything is charged.
        Reject breach = Reject.None;
        k = v.session;
        while (k != address(0) && breach == Reject.None) {
            Session storage a = _sessions[k];
            if (a.registeredPayeesOnly && agentIdOf[v.payee] == 0) breach = Reject.UnregisteredPayee;
            else if (a.maxPerCall != 0 && uint256(amount) > uint256(a.maxPerCall) * calls) breach = Reject.PerCallCap;
            else if (uint256(a.spent) + amount > a.lifetimeCap) breach = Reject.LifetimeCap;
            else if (uint256(_periodSpent(a)) + amount > a.periodCap) breach = Reject.PeriodCap;
            k = a.parent;
        }
        if (breach != Reject.None) {
            _strike(v.session, v.payer, breach);
            return (breach, 0, 0);
        }
        return (Reject.None, amount, calls);
    }

    function _charge(address key, uint128 amount) private {
        while (key != address(0)) {
            Session storage a = _sessions[key];
            if (block.timestamp >= uint256(a.periodStart) + a.period) {
                // Roll the window forward in whole periods so budgets don't drift.
                uint256 elapsed = block.timestamp - a.periodStart;
                a.periodStart += uint64(elapsed - (elapsed % a.period));
                a.periodSpent = 0;
            }
            a.periodSpent += amount;
            a.spent += amount;
            key = a.parent;
        }
    }

    function _strike(address key, address member, Reject why) private {
        Session storage s = _sessions[key];
        uint8 strikes = s.strikes + 1;
        s.strikes = strikes;
        statsOf[member].strikes += 1;
        emit SessionStruck(key, why, strikes);
        if (strikes >= STRIKE_LIMIT && !s.frozen) {
            s.frozen = true;
            if (s.revokedAt == 0) s.revokedAt = uint64(block.timestamp);
            emit SessionRevoked(key, address(this), true);
        }
    }

    function _addNet(Batch memory b, address m, int256 delta) private pure {
        for (uint256 i; i < b.n; ++i) {
            if (b.members[i] == m) {
                b.nets[i] += delta;
                return;
            }
        }
        b.members[b.n] = m;
        b.nets[b.n] = delta;
        ++b.n;
    }

    function _periodSpent(Session storage a) private view returns (uint128) {
        return block.timestamp >= uint256(a.periodStart) + a.period ? 0 : a.periodSpent;
    }

    function _isLive(address key) private view returns (bool) {
        address k = key;
        while (k != address(0)) {
            Session storage a = _sessions[k];
            if (a.frozen || a.revokedAt != 0 || block.timestamp > a.expiresAt) return false;
            k = a.parent;
        }
        return true;
    }

    // ═════════════════════════════════════════════ views ═════════════════════════════════════════════

    function voucherDigest(Voucher calldata v) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(abi.encode(VOUCHER_TYPEHASH, v.payer, v.payee, v.session, v.cumulative, v.calls))
        );
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    function sessionOf(address key) external view returns (Session memory) {
        return _sessions[key];
    }

    function isLive(address key) external view returns (bool) {
        return _sessions[key].member != address(0) && _isLive(key);
    }

    /// @notice What `key` may still spend right now (min over its delegation chain).
    function sessionHeadroom(address key) public view returns (uint256 room) {
        if (_sessions[key].member == address(0) || !_isLive(key)) return 0;
        room = type(uint256).max;
        address k = key;
        while (k != address(0)) {
            Session storage a = _sessions[k];
            uint256 life = a.lifetimeCap - a.spent;
            uint256 per = a.periodCap - _periodSpent(a);
            uint256 r = life < per ? life : per;
            if (r < room) room = r;
            k = a.parent;
        }
    }

    /// @notice Balance a payee should count on: balance minus any pending withdrawal.
    function available(address member) public view returns (uint256) {
        uint256 bal = balanceOf[member];
        uint256 pending = pendingWithdrawal[member].amount;
        return pending >= bal ? 0 : bal - pending;
    }

    // ═════════════════════════════════════════════ admin ═════════════════════════════════════════════

    /// @notice Optional clearing fee on gross volume, paid by the payee to `recipient`. Capped at 0.5%.
    function setFee(uint16 bps, address recipient) external onlyOwner {
        if (bps > MAX_FEE_BPS) revert FeeTooHigh();
        if (bps != 0 && recipient == address(0)) revert ZeroAddress();
        feeBps = bps;
        feeRecipient = recipient;
        emit FeeSet(bps, recipient);
    }

    /// @notice Stops deposits, new sessions and settlement. Withdrawals keep working.
    function setPaused(bool p) external onlyOwner {
        paused = p;
        emit PausedSet(p);
    }
}
