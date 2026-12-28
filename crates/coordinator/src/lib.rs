//! Single-active workspace coordination.
//!
//! One writer (the gateway process, guarded by an OS file lock) owns a SQLite database holding:
//! * the lease row (`none | active | transferring | blocked`) with a monotonic fencing `generation`;
//! * a grant history used to audit that leases never overlap;
//! * dispatched operations, so a handoff can tell "safe" from "unknown side effects".
//!
//! Invariants (enforced in `BEGIN IMMEDIATE` transactions, verified by `audit`):
//! 1. at most one active lease at any instant;
//! 2. generations are strictly monotonic and never reused (also across database loss: the caller seeds a new
//!    database with [`Coordinator::open_fresh`]);
//! 3. `blocked` is never released implicitly: only [`Coordinator::reconcile`] leaves it;
//! 4. ordering and fencing never depend on the wall clock.

mod identity;
mod lock;
mod store;

pub use codemcp_protocol::Category;
pub use identity::{
    FolderUri, IdentityError, canonical_folder, root_id, topology_token, workspace_identity,
};
pub use lock::{LockOutcome, OwnerLock, try_owner_lock};
pub use store::{
    Admission, BlockReason, CoordError, Coordinator, Denied, Lease, OpFilter, OpMeta, OpRow,
    Outcome, Registered, Snapshot, State, Transfer, WindowInfo, WindowView,
};
