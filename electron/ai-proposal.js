const { validateActions } = require("./ai.js");

// Validate through the renderer's exact action contract, without committing.
// Context may be a full state or aiContext's bounded calendar/task snapshot.
function createProposalValidator(model, prepareAiActions, now = Date.now) {
  return (actions, context) => {
    validateActions(actions);
    if (!actions.length) return;
    const data = JSON.parse(context);
    const source = data.state ?? (Object.hasOwn(data, "version") ? data : {
      version: 2, projects: data.projects, tasks: data.tasks, schedules: data.schedules ?? [], sample: false,
    });
    const state = model.normalizeState(source);
    const proposal = prepareAiActions(state, actions, new Date(now()));
    model.normalizeState(proposal.state);
  };
}

module.exports = { createProposalValidator };
