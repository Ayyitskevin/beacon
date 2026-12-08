//! The provider adapter for Outcome-fidelity evaluation.
//!
//! R81 step 1 lands ONLY the pure reply seam. The trait, `ScriptedAdapter`, the bounded reader,
//! the generation agent, the observation mapping and the context guard are S3-A commit 2 and are
//! deliberately absent here: S3's transition codec and owner replay depend on the seam's types and
//! on nothing else in this module, so the seam ships first and alone.

pub(crate) mod reply;
