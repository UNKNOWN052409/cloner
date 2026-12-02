use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
pub struct PromptDraft {
    pub original: String,
    pub proposed: String,
    pub classification: &'static str,
    pub additions: Vec<&'static str>,
    pub assumptions: Vec<String>,
    pub note: &'static str,
}

pub fn analyze_and_enhance(prompt: &str) -> PromptDraft {
    let original = prompt.to_owned();
    let normalized = prompt.to_ascii_lowercase();
    let has_acceptance = [
        "acceptance criteria",
        "verify",
        "test",
        "must pass",
        "done when",
    ]
    .iter()
    .any(|needle| normalized.contains(needle));
    let has_constraints = ["constraint", "do not", "must not", "scope", "limited to"]
        .iter()
        .any(|needle| normalized.contains(needle));
    let complete = prompt.trim().len() > 220 && has_acceptance && has_constraints;
    let classification = if prompt.trim().len() < 60 {
        "clear_but_incomplete"
    } else if complete {
        "clear_and_detailed"
    } else {
        "partially_specified"
    };
    let mut additions = Vec::new();
    if !has_acceptance {
        additions.push("verifiable acceptance checks");
    }
    if !has_constraints {
        additions.push("scope and constraint preservation");
    }
    let proposed = if complete || prompt.trim().is_empty() {
        original.clone()
    } else {
        format!(
            "{original}\n\nPlease state your understanding of the objective and scope, identify assumptions or missing information without inventing facts, and provide verifiable acceptance checks."
        )
    };
    PromptDraft {
        original,
        proposed,
        classification,
        additions,
        assumptions: Vec::new(),
        note: "Deterministic local analysis only; no model judgment or factual expansion was performed.",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn complete_spec_is_preserved_verbatim() {
        let text = format!(
            "{} Constraints: do not alter the public API. Acceptance criteria: tests pass.",
            "Implement the carefully scoped parser update with traceable errors. ".repeat(4)
        );
        let draft = analyze_and_enhance(&text);
        assert_eq!(draft.classification, "clear_and_detailed");
        assert_eq!(draft.proposed, text);
    }

    #[test]
    fn vague_prompt_gets_verification_scaffold_without_assumptions() {
        let draft = analyze_and_enhance("Make an IDE.");
        assert_eq!(draft.classification, "clear_but_incomplete");
        assert!(draft.proposed.contains("verifiable acceptance checks"));
        assert!(draft.assumptions.is_empty());
    }
}
