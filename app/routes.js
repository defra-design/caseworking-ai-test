const govukPrototypeKit = require('govuk-prototype-kit')
const router = govukPrototypeKit.requests.setupRouter()
// express isn't a direct project dependency; reach it through the kit's bundle.
const express = require('govuk-prototype-kit/node_modules/express')

// Make the case 3 tasklist data model available to all templates as `tasklistData`.
// The data file is reloaded on each request so /builder/persist edits are picked up live.
const path = require('path')
const fs = require('fs')

// Serve the accessible-autocomplete dist files (CSS/JS) from node_modules.
// Used by /FRPS-D2/case2/calculations-new2 to power the parcel search.
router.use('/vendor/accessible-autocomplete', express.static(
  path.join(__dirname, '..', 'node_modules', 'accessible-autocomplete', 'dist')
))
const tasklistDataPath = path.join(__dirname, 'data', 'd2-case-tasklist.js')

function loadTasklistData () {
  delete require.cache[require.resolve(tasklistDataPath)]
  return require(tasklistDataPath)
}

router.use(function (req, res, next) {
  const live = loadTasklistData()
  res.locals.tasklistData = live
  if (req.session && req.session.data) {
    req.session.data.tasklistData = live
  }
  next()
})

// Expose the Grasslands team reference data to every template (tab label,
// "Switch team" dropdown, team filtering). Reloaded per request so edits to
// data/grasslands-teams.js are picked up live.
const grasslandsTeamsPath = path.join(__dirname, 'data', 'grasslands-teams.js')
router.use(function (req, res, next) {
  delete require.cache[require.resolve(grasslandsTeamsPath)]
  const gt = require(grasslandsTeamsPath)
  res.locals.grasslandsTeams = gt.teams
  res.locals.grasslandsTeamNames = gt.nameById
  next()
})

// ============================================================
// Case notes — "Add a note" for the caseworking areas
// Each area has <folder>/notes and <folder>/add-a-note. Saved notes live in
// data.caseNotes[folder], newest first, and reach the list as `addedNotes`.
// (Water management keeps its own add-note routes further down.)
// ============================================================

const NOTE_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

router.use(function (req, res, next) {
  const m = req.path.match(/^\/(.+)\/(notes\d?|add-a-note)$/)
  if (m) {
    const all = (req.session && req.session.data && req.session.data.caseNotes) || {}
    res.locals.addedNotes = all[m[1]] || []
    // PB D1 has variant lists (notes2, notes3): Save goes back to the one you came from
    if (/^notes\d$/.test(req.query.from)) res.locals.returnTo = req.query.from
  }
  next()
})

router.post(/^\/(.+)\/add-a-note$/, function (req, res, next) {
  const folder = req.params[0]
  if (folder.indexOf('..') !== -1 || !fs.existsSync(path.join(__dirname, 'views', folder, 'add-a-note.html'))) return next()
  const returnTo = /^notes\d$/.test(req.body.returnTo) ? req.body.returnTo : 'notes'
  const text = String(req.body.noteText || '').trim()
  delete req.session.data.noteText
  delete req.session.data.returnTo
  if (!text) {
    return res.render(folder + '/add-a-note', { noteError: 'Enter a note', returnTo: returnTo === 'notes' ? '' : returnTo })
  }
  const now = new Date()
  const d = req.session.data
  d.caseNotes = d.caseNotes || {}
  d.caseNotes[folder] = [{
    date: now.getDate() + ' ' + NOTE_MONTHS[now.getMonth()] + ' ' + now.getFullYear(),
    sort: now.getTime(),
    note: text,
    by: /^(FG-casework|FRPS-PB)/.test(folder) ? 'Emily Carter' : 'A Jones'
  }].concat(d.caseNotes[folder] || [])
  req.session.save(function () { res.redirect('/' + folder + '/' + returnTo) })
})

// ============================================================
// Research archive — change-history surface for the pattern library
// Reads app/research-archive/manifest.json (v2 contract) fresh per request
// so edits show live. Order + per-screen version are DERIVED here from
// reports[].fieldworkDate — never stored on a capture. See
// research-archive/schema-notes.md.
// ============================================================

const researchManifestPath = path.join(__dirname, 'research-archive', 'manifest.json')

function loadManifest () {
  return JSON.parse(fs.readFileSync(researchManifestPath, 'utf8'))
}

// fieldworkDate is the authoritative sort key; fall back to display `date`.
function fieldworkTime (report) {
  if (!report) return 0
  const iso = report.fieldworkDate || (report.date ? report.date + '-01' : '1970-01-01')
  const t = Date.parse(iso)
  return Number.isNaN(t) ? 0 : t
}

// Lower number = more severe; used to sort the outstanding backlog.
const VERDICT_SEVERITY = { problem: 0, mixed: 1, 'mostly-worked': 2, worked: 3 }

function rollupRecs (recs) {
  const c = { addressed: 0, partial: 0, outstanding: 0, rejected: 0, total: recs.length }
  recs.forEach(function (r) { if (c[r.status] !== undefined) c[r.status]++ })
  const pct = function (n) { return c.total ? Math.round((n / c.total) * 100) : 0 }
  c.pctDone = pct(c.addressed)
  c.pctPart = pct(c.partial)
  c.pctOut = pct(c.outstanding)
  c.pctNo = pct(c.rejected)
  c.openCount = c.outstanding + c.partial
  return c
}

// Parse an ISO date string (e.g. a version sortDate) to a sortable number.
function dateTime (s) {
  const t = Date.parse(s || '')
  return Number.isNaN(t) ? 0 : t
}

// Human-readable date — "17 June 2025" (day precision) or "June 2025" (month).
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December']
function prettyDate (iso, precision) {
  if (!iso) return ''
  const p = String(iso).split('-')
  const mi = parseInt(p[1], 10) - 1
  if (mi < 0 || mi > 11) return iso
  if (precision === 'month' || !p[2]) return MONTH_NAMES[mi] + ' ' + p[0]
  return parseInt(p[2], 10) + ' ' + MONTH_NAMES[mi] + ' ' + p[0]
}

// Roll up persona needs by status (met / partial / unmet) + provenance.
function rollupNeeds (list) {
  const c = { met: 0, partial: 0, unmet: 0, total: list.length, fromResearch: 0, added: 0 }
  list.forEach(function (n) {
    if (c[n.status] !== undefined) c[n.status]++
    if (n.source === 'research') c.fromResearch++; else c.added++
  })
  const pct = function (x) { return c.total ? Math.round((x / c.total) * 100) : 0 }
  c.pctMet = pct(c.met)
  c.pctPart = pct(c.partial)
  c.pctUnmet = pct(c.unmet)
  c.openCount = c.partial + c.unmet
  return c
}

// Build the fully-derived archive model the templates render from.
function buildResearchArchive () {
  const m = loadManifest()
  const reportById = {}
  m.reports.forEach(function (r) {
    r.indicative = !!(r.sampleSize && r.sampleSize <= 5)
    reportById[r.id] = r
  })

  const screens = Object.keys(m.screens).map(function (id) {
    const meta = m.screens[id]
    const caps = m.captures
      .filter(function (c) { return c.screenId === id })
      .map(function (c) { return Object.assign({}, c, { report: reportById[c.reportId] }) })
      .sort(function (a, b) { return fieldworkTime(a.report) - fieldworkTime(b.report) })

    caps.forEach(function (c, i) {
      c.version = i + 1
      c.isBaseline = i === 0
      c.previous = i > 0 ? caps[i - 1] : null
      c.recommendedChanges = c.recommendedChanges || []
      c.rollup = rollupRecs(c.recommendedChanges)
    })

    const recs = caps.reduce(function (acc, c) { return acc.concat(c.recommendedChanges) }, [])
    const latest = caps[caps.length - 1] || null

    // Version spine: a screen's history is its design versions (sorted by
    // sortDate). A research capture attaches to a version via screenId@date;
    // a version may have no capture (design-only) and still renders.
    const screenVersions = (m.versions || [])
      .filter(function (v) { return v.screenId === id })
      .slice()
      .sort(function (a, b) { return dateTime(a.sortDate) - dateTime(b.sortDate) })
      .map(function (v, i) {
        const cap = caps.find(function (c) { return (c.screenId + '@' + (c.report ? c.report.date : '')) === v.versionId }) || null
        const displayDate = cap
          ? prettyDate(cap.report.fieldworkDate, cap.report.datePrecision)
          : prettyDate(v.sortDate, 'month')
        return Object.assign({}, v, { label: i + 1, isBaseline: i === 0, capture: cap, displayDate: displayDate })
      })
    screenVersions.forEach(function (v, i) { v.previous = i > 0 ? screenVersions[i - 1] : null })

    // Hero image = most recent version that has a screenshot; last-changed = newest version date.
    let heroImage = null
    for (let hv = screenVersions.length - 1; hv >= 0; hv--) { if (screenVersions[hv].image) { heroImage = screenVersions[hv].image; break } }
    const lastVersion = screenVersions[screenVersions.length - 1] || null

    const screenNeeds = (m.needs || []).filter(function (n) { return (n.relatedScreens || []).indexOf(id) !== -1 })

    return Object.assign({}, meta, {
      id: id,
      captures: caps,
      captureCount: caps.length,
      versions: screenVersions,
      versionCount: screenVersions.length,
      heroImage: heroImage,
      lastChangedDate: lastVersion ? lastVersion.date : null,
      needs: screenNeeds,
      latestVerdict: latest ? latest.verdict : null,
      rollup: rollupRecs(recs)
    })
  })

  const allRecs = screens.reduce(function (acc, s) {
    return acc.concat(s.captures.reduce(function (a, c) { return a.concat(c.recommendedChanges) }, []))
  }, [])

  // Flat backlog of every open (outstanding/partial) recommendation, with
  // screen + report context, sorted by verdict severity then recency.
  const backlog = []
  screens.forEach(function (s) {
    s.captures.forEach(function (c) {
      c.recommendedChanges.forEach(function (r) {
        if (r.status === 'outstanding' || r.status === 'partial') {
          backlog.push({
            rec: r,
            screenId: s.id,
            screenTitle: s.title,
            area: s.area,
            currentScreen: s.currentScreen,
            verdict: c.verdict,
            report: c.report
          })
        }
      })
    })
  })
  backlog.sort(function (a, b) {
    const sv = (VERDICT_SEVERITY[a.verdict] || 9) - (VERDICT_SEVERITY[b.verdict] || 9)
    if (sv !== 0) return sv
    return fieldworkTime(b.report) - fieldworkTime(a.report)
  })

  const areas = screens.reduce(function (acc, s) {
    if (s.area && acc.indexOf(s.area) === -1) acc.push(s.area)
    return acc
  }, [])

  // Reports list (newest first), each augmented with what it captured so the
  // archive index can show report-level findings — including discovery reports
  // that have themes but no screen captures.
  const reportsList = m.reports.slice()
    .sort(function (a, b) { return fieldworkTime(b) - fieldworkTime(a) })
    .map(function (r) {
      const caps = m.captures.filter(function (c) { return c.reportId === r.id })
      const screenIds = []
      caps.forEach(function (c) { if (screenIds.indexOf(c.screenId) === -1) screenIds.push(c.screenId) })
      return Object.assign({}, r, {
        captureCount: caps.length,
        screenIds: screenIds,
        screenCount: screenIds.length
      })
    })

  // --- Pillar the archive around the three interface-development stages ---
  // Each screen-testing report carries a `stage` (1/2/3); discovery/survey
  // reports carry none and fall into "Context". Screens tested in a stage are
  // derived from that stage's captures; a capture with no findings and no
  // recommendations means "tested, no issues recorded".
  const STAGE_META = {
    1: { n: 1, title: 'Stage 1 — FG-casework', blurb: 'The first built caseworking interface (case list + case view), tested as an early concept.', liveUrl: '/FG-casework/caselist-my' },
    2: { n: 2, title: 'Stage 2 — FRPS Private Beta, Day 1', blurb: 'The HTML prototype iteration built for the SFI Private Beta Day 1, tested with appraisers and SFI processors.', liveUrl: '/FRPS-PB-D1/caselist-my' },
    3: { n: 3, title: 'Stage 3 — FRPS-D2', blurb: 'The current iteration, tested for the amend-application-pre-agreement flow.', liveUrl: '/FRPS-D2/caseReal/tasklist-stage' }
  }

  function stageScreens (n) {
    const out = []
    screens.forEach(function (s) {
      const caps = s.captures.filter(function (c) { return c.report && c.report.iteration === n })
      if (!caps.length) return
      const c = caps[caps.length - 1]
      const noIssues = (!c.findings || c.findings.length === 0) &&
                       (!c.recommendedChanges || c.recommendedChanges.length === 0)
      out.push({ id: s.id, title: s.title, currentScreen: s.currentScreen, verdict: c.verdict, noIssues: noIssues, shipped: c.shippedInStage !== false })
    })
    return out
  }

  const stages = [1, 2, 3].map(function (n) {
    return Object.assign({}, STAGE_META[n], {
      reports: reportsList.filter(function (r) { return r.iteration === n }),
      screens: stageScreens(n)
    })
  })

  const contextReports = reportsList.filter(function (r) { return !r.iteration })

  // --- Personas & needs (Move 4) ---
  const allNeeds = (m.needs || []).map(function (n) {
    const screenTitles = (n.relatedScreens || []).map(function (sid) { return m.screens[sid] ? m.screens[sid].title : sid })
    const persona = m.personas && m.personas[n.personaId] ? m.personas[n.personaId] : null
    return Object.assign({}, n, { screenTitles: screenTitles, personaName: persona ? persona.name : n.personaId })
  })
  const personas = Object.keys(m.personas || {}).map(function (pid) {
    const pneeds = allNeeds.filter(function (n) { return n.personaId === pid })
    return Object.assign({}, m.personas[pid], { id: pid, needs: pneeds, rollup: rollupNeeds(pneeds) })
  })

  // Screens with a tracked history but no research captures yet.
  const screensNoResearch = screens.filter(function (s) { return s.captureCount === 0 })

  return {
    imageBase: m.imageBase,
    screens: screens,
    reports: reportsList,
    stages: stages,
    contextReports: contextReports,
    grasslandsChanges: m.grasslandsChanges || [],
    personas: personas,
    needs: allNeeds,
    needsRollup: rollupNeeds(allNeeds),
    screensNoResearch: screensNoResearch,
    archiveRollup: rollupRecs(allRecs),
    backlog: backlog,
    areas: areas
  }
}

// Research history — hub landing (links to the four areas).
router.get('/pattern-library/research', function (req, res) {
  res.render('pattern-library/research/index', { archive: buildResearchArchive(), researchArea: 'hub' })
})

// Area 1 — Background research (discovery / survey studies + themes).
router.get('/pattern-library/research/background', function (req, res) {
  res.render('pattern-library/research/background', { archive: buildResearchArchive(), researchArea: 'background' })
})

// Area 2 — Screen histories index (stage pillars + screens grid + filter).
router.get('/pattern-library/research/screens', function (req, res) {
  const archive = buildResearchArchive()
  const filter = req.query.filter || 'all' // all | unresolved | changed
  const area = req.query.area || ''
  let screens = archive.screens
  if (area) screens = screens.filter(function (s) { return s.area === area })
  if (filter === 'unresolved') {
    screens = screens.filter(function (s) { return s.rollup.openCount > 0 })
  } else if (filter === 'changed') {
    screens = screens.filter(function (s) { return s.versionCount > 1 })
  }
  res.render('pattern-library/research/screens', {
    archive: archive,
    researchArea: 'screens',
    screensFiltered: screens,
    screensDeployed: screens.filter(function (s) { return s.deployed }),
    screensNotDeployed: screens.filter(function (s) { return !s.deployed }),
    filter: filter,
    area: area
  })
})

// Area 2 — one screen's history.
router.get('/pattern-library/research/screens/:screenId', function (req, res, next) {
  const archive = buildResearchArchive()
  const screen = archive.screens.find(function (s) { return s.id === req.params.screenId })
  if (!screen) return next()
  res.render('pattern-library/research/screen', { archive: archive, screen: screen, researchArea: 'screens' })
})

// Area 3 — Personas & needs (list).
router.get('/pattern-library/research/personas', function (req, res) {
  res.render('pattern-library/research/personas', { archive: buildResearchArchive(), researchArea: 'personas' })
})

// Area 3 — one persona.
router.get('/pattern-library/research/personas/:personaId', function (req, res, next) {
  const archive = buildResearchArchive()
  const persona = archive.personas.find(function (p) { return p.id === req.params.personaId })
  if (!persona) return next()
  res.render('pattern-library/research/persona', { archive: archive, persona: persona, researchArea: 'personas' })
})

// Area 4 — Coverage (rollups, outstanding backlog, grasslands, needs-met, no-research).
router.get('/pattern-library/research/coverage', function (req, res) {
  res.render('pattern-library/research/coverage', { archive: buildResearchArchive(), researchArea: 'coverage' })
})

// ============================================================
// Builder — edit and persist the case 3 tasklist data file
// ============================================================

function getDraft (req) {
  if (!req.session.data.tasklistDraft) {
    req.session.data.tasklistDraft = JSON.parse(JSON.stringify(loadTasklistData()))
  }
  return req.session.data.tasklistDraft
}

function asArray (v) {
  if (v === undefined || v === null) return []
  return Array.isArray(v) ? v : [v]
}

router.get('/builder', function (req, res) {
  res.render('builder/index')
})

router.get('/builder/edit-task', function (req, res) {
  req.session.data.key = req.query.key
  res.render('builder/edit-task')
})

router.get('/builder/edit-stage', function (req, res) {
  req.session.data.key = req.query.key
  res.render('builder/edit-stage')
})

router.get('/builder/edit-decision', function (req, res) {
  req.session.data.key = req.query.key
  res.render('builder/edit-decision')
})

router.post('/builder/save-task', function (req, res) {
  const draft = getDraft(req)
  const k = req.body.key
  const t = draft.tasks[k] || {}
  t.linkText = req.body.linkText
  t.href = req.body.href
  if (req.body.hrefIfFinanceOfficer) t.hrefIfFinanceOfficer = req.body.hrefIfFinanceOfficer
  else delete t.hrefIfFinanceOfficer
  t.decisionField = req.body.decisionField
  t.acceptedValue = req.body.acceptedValue
  t.statusField = req.body.statusField
  t.tagField = req.body.tagField
  draft.tasks[k] = t
  req.session.data.tasklistDraftDirty = true
  res.redirect('/builder')
})

router.post('/builder/save-stage', function (req, res) {
  const draft = getDraft(req)
  const k = req.body.key
  const s = draft.stages[k] || {}
  s.heading = req.body.heading
  s.intro = req.body.intro || null
  s.taskListHeading = req.body.taskListHeading || null
  s.tasks = (req.body.tasks || '').split(',').map(x => x.trim()).filter(Boolean)
  if (req.body.defaultStatusTagClass || req.body.defaultStatusTagText) {
    s.defaultStatusTag = { class: req.body.defaultStatusTagClass, text: req.body.defaultStatusTagText }
  }
  s.decision = req.body.decision || null
  if (req.body.actionType) {
    s.action = { type: req.body.actionType, text: req.body.actionText }
    if (req.body.actionHref) s.action.href = req.body.actionHref
  } else {
    s.action = null
  }
  draft.stages[k] = s
  req.session.data.tasklistDraftDirty = true
  res.redirect('/builder')
})

router.post('/builder/save-decision', function (req, res) {
  const draft = getDraft(req)
  const k = req.body.key
  const d = draft.decisionOptions[k] || {}
  d.legend = req.body.legend
  d.legendHint = req.body.legendHint || undefined
  d.formField = req.body.formField
  d.conditionalNoteField = req.body.conditionalNoteField
  d.conditionalHint = req.body.conditionalHint
  if (d.legendHint === undefined) delete d.legendHint
  const values = asArray(req.body.optValue)
  const labels = asArray(req.body.optLabel)
  d.options = []
  for (let i = 0; i < values.length; i++) {
    const v = (values[i] || '').trim()
    const l = (labels[i] || '').trim()
    if (v) d.options.push({ value: v, label: l || v })
  }
  draft.decisionOptions[k] = d
  req.session.data.tasklistDraftDirty = true
  res.redirect('/builder')
})

router.post('/builder/persist', function (req, res) {
  const draft = req.session.data.tasklistDraft
  if (!draft) return res.redirect('/builder')
  const out = '// Auto-generated by /builder/persist. Run-time edits saved here.\n' +
              'module.exports = ' + JSON.stringify(draft, null, 2) + ';\n'
  fs.writeFileSync(tasklistDataPath, out)
  delete req.session.data.tasklistDraft
  delete req.session.data.tasklistDraftDirty
  res.redirect('/builder')
})

router.get('/builder/discard', function (req, res) {
  delete req.session.data.tasklistDraft
  delete req.session.data.tasklistDraftDirty
  res.redirect('/builder')
})

// ============================================================
// Builder /new — guided flow that creates a new tasklist data file
// ============================================================

function getFlow (req) {
  if (!req.session.data.builderFlow) {
    req.session.data.builderFlow = { stageCount: 0, stages: [], setupIndex: 0, cur: { stage: 0, task: 0 } }
  }
  return req.session.data.builderFlow
}

function stagePrefix (name) {
  const alpha = (name || '').replace(/[^a-zA-Z]/g, '')
  return (alpha.slice(0, 3) || 'stg').toLowerCase()
}

function newDecisionFromBody (body, idx) {
  const label = asArray(body.decLabel)[idx] || ''
  const cs    = asArray(body.decChangesStage)[idx] || ''
  const ts    = asArray(body.decTargetStage)[idx] || ''
  const css   = asArray(body.decChangesStatus)[idx] || ''
  const stxt  = asArray(body.decStatusText)[idx] || ''
  const tag   = asArray(body.decTagClass)[idx] || ''
  const reqAllRaw = asArray(body.decReqAllTasks)
  const reqAll    = reqAllRaw[idx] === 'yes'
  const reasonF   = asArray(body.decReasonField)[idx] || ''
  return {
    label: label,
    changesStage: cs === 'yes',
    targetStage: ts,
    changesStatus: css === 'yes',
    statusText: stxt,
    tagClass: tag,
    requiresAllTasksAccepted: reqAll,
    reasonField: reasonF
  }
}

router.get('/builder/new', function (req, res) {
  res.render('builder/new/start')
})

// ----- Loader: open an existing builder-tasklist file in the CYA -----

router.get('/builder/loader', function (req, res) {
  const dir = path.join(__dirname, 'data')
  const files = fs.readdirSync(dir).filter(f => /^builder-tasklist-.*\.js$/.test(f)).sort().reverse()
  res.render('builder/loader', { loaderFiles: files })
})

function fileToFlow (filePath) {
  delete require.cache[require.resolve(filePath)]
  const m = require(filePath)
  const flow = { stageCount: 0, stages: [], setupIndex: 0, cur: { stage: 0, task: 0 } }
  const stageKeys = Object.keys(m.stages || {})
  flow.stageCount = stageKeys.length
  stageKeys.forEach((sk, sIdx) => {
    const sObj = m.stages[sk]
    const decGroup = (m.decisionOptions || {})[sObj.decisionGroup] || {}
    const outcomes = (decGroup.options || []).map(o => o.label).join(', ')
    const tasks = (sObj.tasks || []).map(tk => {
      const t = (m.tasks || {})[tk] || {}
      return { pageTitle: t.pageTitle || '', preOutcomesHtml: t.preOutcomesHtml || '' }
    })
    const cond = sObj.conditional || null
    flow.stages.push({
      name: sObj.heading || sk,
      prefix: sObj.prefix || sk,
      taskCount: tasks.length,
      tasks: tasks,
      description: sObj.description || '',
      hasConditional: !!(cond && (cond.field || cond.when || cond.text)),
      conditionalField: cond ? (cond.field || '') : '',
      conditionalEquals: cond ? (cond.equals !== undefined ? cond.equals : '') : '',
      conditionalText: cond ? (cond.text || '') : '',
      outcomes: outcomes,
      acceptedOutcome: decGroup.acceptedValue || '',
      decisions: (sObj.decisions || []).map(d => ({
        label: d.label || '',
        changesStage: !!d.stageChange,
        targetStage: d.stageChange || '',
        changesStatus: !!d.statusChange,
        statusText: d.statusChange ? d.statusChange.status : '',
        tagClass: d.statusChange ? d.statusChange.tag : '',
        requiresAllTasksAccepted: !!d.requiresAllTasksAccepted,
        reasonField: d.reasonField || ''
      }))
    })
  })
  return flow
}

router.post('/builder/loader/load', function (req, res) {
  const file = req.body.file
  if (!file || !/^builder-tasklist-.*\.js$/.test(file)) return res.redirect('/builder/loader')
  const filePath = path.join(__dirname, 'data', file)
  if (!fs.existsSync(filePath)) return res.redirect('/builder/loader')
  req.session.data.builderFlow = fileToFlow(filePath)
  res.redirect('/builder/new/check-answers')
})

router.post('/builder/new/start', function (req, res) {
  const n = parseInt(req.body.stageCount, 10) || 0
  const flow = { stageCount: n, stages: [], setupIndex: 0, cur: { stage: 0, task: 0 } }
  for (let i = 0; i < n; i++) flow.stages.push({ name: '', prefix: '', taskCount: 0, tasks: [], description: '', hasConditional: false, conditionalField: '', conditionalEquals: '', conditionalText: '', outcomes: '', acceptedOutcome: '', decisions: [{}] })
  req.session.data.builderFlow = flow
  res.redirect('/builder/new/stage-setup')
})

router.get('/builder/new/stage-setup', function (req, res) {
  res.render('builder/new/stage-setup')
})

router.post('/builder/new/stage-setup', function (req, res) {
  const flow = getFlow(req)
  const i = parseInt(req.body.index, 10)
  const tc = parseInt(req.body.taskCount, 10) || 0
  const stage = flow.stages[i]
  stage.name = req.body.stageName || ('Stage ' + (i + 1))
  stage.prefix = stagePrefix(stage.name)
  stage.taskCount = tc
  if (!stage.tasks || stage.tasks.length !== tc) {
    stage.tasks = []
    for (let t = 0; t < tc; t++) stage.tasks.push({})
  }
  stage.description = req.body.description || ''
  const hcRaw = req.body.hasConditional
  stage.hasConditional = Array.isArray(hcRaw) ? hcRaw.indexOf('yes') !== -1 : hcRaw === 'yes'
  stage.conditionalField = req.body.conditionalField || ''
  stage.conditionalEquals = req.body.conditionalEquals || ''
  stage.conditionalText = req.body.conditionalText || ''
  stage.outcomes = req.body.outcomes || ''
  stage.acceptedOutcome = req.body.acceptedOutcome || ''

  const labels = asArray(req.body.decLabel)
  stage.decisions = []
  for (let d = 0; d < labels.length; d++) {
    stage.decisions.push(newDecisionFromBody(req.body, d))
  }
  if (stage.decisions.length === 0) stage.decisions.push({})

  if (req.body.action === 'add-decision') {
    stage.decisions.push({})
    return res.redirect('/builder/new/stage-setup')
  }

  if (flow.editReturn) {
    const anchor = flow.editReturn
    delete flow.editReturn
    return res.redirect('/builder/new/check-answers#' + anchor)
  }

  if (i + 1 < flow.stageCount) {
    flow.setupIndex = i + 1
    return res.redirect('/builder/new/stage-setup')
  }
  // All stages set up — jump to the first stage that has any tasks.
  // Stages with 0 tasks (terminal / note-and-button) skip the task capture loop.
  const firstWithTasks = flow.stages.findIndex(function (s) { return (s.taskCount || 0) > 0 })
  if (firstWithTasks === -1) return res.redirect('/builder/new/stages-list')
  flow.cur = { stage: firstWithTasks, task: 0 }
  res.redirect('/builder/new/task')
})

router.get('/builder/new/task', function (req, res) {
  res.render('builder/new/task-form')
})

router.post('/builder/new/task', function (req, res) {
  const flow = getFlow(req)
  const s = parseInt(req.body.stage, 10)
  const t = parseInt(req.body.task, 10)
  flow.stages[s].tasks[t] = {
    pageTitle: req.body.pageTitle || '',
    preOutcomesHtml: req.body.preOutcomesHtml || ''
  }
  flow.cur = { stage: s, task: t }
  if (flow.editReturn) {
    const anchor = flow.editReturn
    delete flow.editReturn
    return res.redirect('/builder/new/check-answers#' + anchor)
  }
  if (t + 1 < flow.stages[s].taskCount) {
    flow.cur.task = t + 1
    return res.redirect('/builder/new/task')
  }
  res.redirect('/builder/new/tasks-list')
})

router.get('/builder/new/tasks-list', function (req, res) {
  res.render('builder/new/tasks-list')
})

router.post('/builder/new/tasks-list', function (req, res) {
  const flow = getFlow(req)
  const s = parseInt(req.body.stage, 10)
  if (req.body.addAnotherTask === 'yes') {
    flow.stages[s].tasks.push({})
    flow.stages[s].taskCount = flow.stages[s].tasks.length
    flow.cur = { stage: s, task: flow.stages[s].tasks.length - 1 }
    return res.redirect('/builder/new/task')
  }
  // Skip past any later stages that have 0 tasks; they don't need a task-capture loop.
  let nextIdx = -1
  for (let i = s + 1; i < flow.stages.length; i++) {
    if ((flow.stages[i].taskCount || 0) > 0) { nextIdx = i; break }
  }
  if (nextIdx === -1) return res.redirect('/builder/new/stages-list')
  flow.cur = { stage: nextIdx, task: 0 }
  res.redirect('/builder/new/task')
})

router.get('/builder/new/stages-list', function (req, res) {
  res.render('builder/new/stages-list')
})

router.post('/builder/new/stages-list', function (req, res) {
  const flow = getFlow(req)
  if (req.body.addAnotherStage === 'yes') {
    flow.stages.push({ name: '', prefix: '', taskCount: 0, tasks: [], description: '', hasConditional: false, conditionalField: '', conditionalEquals: '', conditionalText: '', outcomes: '', acceptedOutcome: '', decisions: [{}] })
    flow.stageCount = flow.stages.length
    flow.setupIndex = flow.stages.length - 1
    return res.redirect('/builder/new/stage-setup')
  }
  res.redirect('/builder/new/check-answers')
})

router.get('/builder/new/edit-task', function (req, res) {
  const flow = getFlow(req)
  flow.cur = { stage: parseInt(req.query.stage, 10), task: parseInt(req.query.task, 10) }
  flow.editReturn = req.query.return || null
  res.render('builder/new/task-form')
})

router.get('/builder/new/edit-stage', function (req, res) {
  const flow = getFlow(req)
  flow.setupIndex = parseInt(req.query.stage, 10)
  flow.editReturn = req.query.return || null
  res.render('builder/new/stage-setup')
})

router.get('/builder/new/check-answers', function (req, res) {
  res.render('builder/new/check-answers')
})

router.get('/builder/new/save-options', function (req, res) {
  res.render('builder/new/save-options')
})

function slugify (s) {
  return (s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
}

function buildDataModel (flow) {
  const tasks = {}
  const stages = {}
  const decisionOptions = {}
  flow.stages.forEach((stage, sIdx) => {
    const sNum = sIdx + 1
    const stageKey = 'S' + sNum
    const taskKeys = []
    stage.tasks.forEach((task, tIdx) => {
      const tNum = tIdx + 1
      const key = 'S' + sNum + 'T' + tNum
      tasks[key] = {
        pageTitle: task.pageTitle || '',
        preOutcomesHtml: task.preOutcomesHtml || '',
        href: key,
        decisionField: key + 'Outcome',
        acceptedValue: stage.acceptedOutcome || '',
        statusField: key + 'Status',
        tagField: key + 'Tag'
      }
      taskKeys.push(key)
    })
    const decKey = stageKey + 'DecisionOptions'
    const optList = (stage.outcomes || '').split(',').map(s => s.trim()).filter(Boolean)
    decisionOptions[decKey] = {
      legend: 'Outcome',
      formField: stageKey + 'Decision',
      options: optList.map(label => ({ value: label, label: label })),
      acceptedValue: stage.acceptedOutcome || ''
    }
    stages[stageKey] = {
      heading: stage.name || stageKey,
      prefix: stageKey,
      description: stage.description || '',
      conditional: stage.hasConditional ? { field: stage.conditionalField || '', equals: stage.conditionalEquals || '', text: stage.conditionalText || '' } : null,
      tasks: taskKeys,
      decisionGroup: decKey,
      stageDecisionField: stageKey + 'Decision',
      stageStatusField: stageKey + 'Status',
      stageTagField: stageKey + 'Tag',
      decisions: (stage.decisions || []).filter(d => d && d.label).map(d => ({
        label: d.label,
        stageChange: d.changesStage ? d.targetStage : null,
        statusChange: d.changesStatus ? { status: d.statusText, tag: d.tagClass } : null,
        requiresAllTasksAccepted: !!d.requiresAllTasksAccepted,
        reasonField: d.reasonField || ''
      }))
    }
  })
  return { tasks, stages, decisionOptions }
}

function scaffoldCase (caseDir, dataFileBase) {
  const tplDir   = path.join(__dirname, 'views', 'cases', '_template')
  const dstDir   = path.join(__dirname, 'views', 'cases', caseDir)
  const dstInc   = path.join(dstDir, 'includes')
  const d2Dir    = path.join(__dirname, 'views', 'FRPS-D2')
  const d2Inc    = path.join(d2Dir, 'includes')
  if (!fs.existsSync(dstDir)) fs.mkdirSync(dstDir, { recursive: true })
  if (!fs.existsSync(dstInc)) fs.mkdirSync(dstInc, { recursive: true })

  // Includes copied straight across.
  ;['_defra-header.html', '_case-context-strip.html', '_case-nav.html'].forEach(function (f) {
    fs.copyFileSync(path.join(d2Inc, f), path.join(dstInc, f))
  })

  // The FRPS-D2 case nav references "calculations2" — we don't copy that, so retarget to "calculations".
  const navPath = path.join(dstInc, '_case-nav.html')
  fs.writeFileSync(navPath, fs.readFileSync(navPath, 'utf8').replace(/href="calculations2"/g, 'href="calculations"'))

  // Page files copied across with include paths rewritten to point at this case's includes folder.
  const pages = ['application.html', 'calculations.html', 'timeline.html', 'notes.html', 'add-a-note.html', 'agreement.html']
  pages.forEach(function (f) {
    const src = path.join(d2Dir, f)
    if (!fs.existsSync(src)) return
    let html = fs.readFileSync(src, 'utf8')
    html = html.replace(/FRPS-D2\/includes\//g, 'cases/' + caseDir + '/includes/')
    fs.writeFileSync(path.join(dstDir, f), html)
  })

  // Tasklist + task templates with __CASE_DIR__ replaced.
  ;['tasklist.html', 'task.html'].forEach(function (f) {
    let html = fs.readFileSync(path.join(tplDir, f), 'utf8')
    html = html.replace(/__CASE_DIR__/g, caseDir)
    fs.writeFileSync(path.join(dstDir, f), html)
  })

  // Also expose tasklist at the URL the case-nav uses.
  fs.copyFileSync(path.join(dstDir, 'tasklist.html'), path.join(dstDir, 'tasklist-stage.html'))

  const meta = { dataFile: dataFileBase, caseDir: caseDir }
  fs.writeFileSync(path.join(dstDir, 'meta.json'), JSON.stringify(meta, null, 2))
}

function addCaseToIndex (caseName, caseDir, dateStr) {
  const indexPath = path.join(__dirname, 'views', 'index.html')
  let content = fs.readFileSync(indexPath, 'utf8')
  const hrefMarker = 'href="/cases/' + caseDir + '"'
  if (content.indexOf(hrefMarker) !== -1) return // already linked, don't duplicate
  const linkLine = '      <li><a href="/cases/' + caseDir + '">launch ' + caseName + ' (' + dateStr + ')</a></li>'

  if (content.indexOf('New made cases') === -1) {
    const block = '\n    <h2 class="govuk-heading-l">New made cases</h2>\n    <ul class="govuk-list govuk-list--bullet">\n' + linkLine + '\n    </ul>\n  '
    const lastIdx = content.lastIndexOf('{% endblock %}')
    if (lastIdx !== -1) {
      content = content.slice(0, lastIdx) + block + '\n' + content.slice(lastIdx)
    }
  } else {
    const re = /(New made cases[\s\S]*?<ul[^>]*>)([\s\S]*?)(<\/ul>)/
    content = content.replace(re, function (m, h, body, end) {
      return h + body + linkLine + '\n    ' + end
    })
  }
  fs.writeFileSync(indexPath, content)
}

router.post('/builder/new/save', function (req, res) {
  const flow = getFlow(req)
  const model = buildDataModel(flow)

  const rawName = (req.body.filename || '').trim()
  const safe = slugify(rawName) || ('builder-tasklist-' + new Date().toISOString().replace(/[:.]/g, '-'))
  const baseName = safe.indexOf('builder-tasklist-') === 0 ? safe : ('builder-tasklist-' + safe)
  const filename = baseName + '.js'
  const outPath = path.join(__dirname, 'data', filename)
  const out = '// Saved by /builder/new/save on ' + new Date().toISOString() + '\n' +
              'module.exports = ' + JSON.stringify(model, null, 2) + ';\n'
  fs.writeFileSync(outPath, out)
  flow.savedPath = 'app/data/' + filename

  const ccRaw = req.body.createCase
  const createCaseChecked = Array.isArray(ccRaw) ? ccRaw.indexOf('yes') !== -1 : ccRaw === 'yes'
  console.log('[builder/new/save] body =', { filename: req.body.filename, createCase: ccRaw, caseDir: req.body.caseDir, caseName: req.body.caseName, createCaseChecked })

  if (createCaseChecked) {
    const caseDir = slugify(req.body.caseDir)
    const caseName = (req.body.caseName || caseDir).trim()
    console.log('[builder/new/save] createCase branch entered, slugified caseDir =', JSON.stringify(caseDir))
    if (caseDir) {
      try {
        scaffoldCase(caseDir, baseName)
        const dateStr = new Date().toLocaleDateString('en-GB')
        addCaseToIndex(caseName, caseDir, dateStr)
        flow.savedCaseDir = caseDir
        flow.savedCaseName = caseName
        console.log('[builder/new/save] scaffold + index update OK for', caseDir)
      } catch (e) {
        console.error('[builder/new/save] scaffold/index FAILED:', e)
      }
    } else {
      console.log('[builder/new/save] caseDir was blank after slugify — skipping')
    }
  } else {
    console.log('[builder/new/save] createCase not "yes" — skipping')
  }

  res.render('builder/new/saved')
})

// ----- Dynamic case routes -----

function loadCaseMeta (caseDir) {
  const metaPath = path.join(__dirname, 'views', 'cases', caseDir, 'meta.json')
  if (!fs.existsSync(metaPath)) return null
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
  const dataPath = path.join(__dirname, 'data', meta.dataFile + '.js')
  if (!fs.existsSync(dataPath)) return null
  delete require.cache[require.resolve(dataPath)]
  meta.caseData = require(dataPath)
  meta.firstStageKey = Object.keys(meta.caseData.stages)[0]
  return meta
}

function renderCaseTasklist (req, res) {
  const meta = loadCaseMeta(req.params.dir)
  if (!meta) return res.status(404).send('Case not found')
  const sessionData = (req.session && req.session.data) || {}
  const stageKey = sessionData.caseStage || meta.firstStageKey
  const stage = (meta.caseData.stages || {})[stageKey] || {}

  // Filter decisions by per-decision gating (rule 12c).
  const allTasksAccepted = (stage.tasks || []).every(function (tk) {
    const t = meta.caseData.tasks[tk]
    return t && sessionData[t.decisionField] === t.acceptedValue
  })
  const visibleDecisions = (stage.decisions || []).filter(function (d) {
    return !d.requiresAllTasksAccepted || allTasksAccepted
  })

  // Evaluate conditional stage text (field === equals).
  const cond = stage.conditional
  const showConditional = !!(cond && cond.field && cond.equals !== undefined && sessionData[cond.field] === cond.equals)

  res.render('cases/' + req.params.dir + '/tasklist-stage', {
    caseData: meta.caseData,
    caseDir: req.params.dir,
    caseName: req.params.dir,
    firstStageKey: meta.firstStageKey,
    visibleDecisions: visibleDecisions,
    showConditional: showConditional,
    allTasksAccepted: allTasksAccepted
  })
}

router.get('/cases/:dir', function (req, res) {
  res.redirect('/cases/' + req.params.dir + '/tasklist-stage')
})

router.get('/cases/:dir/tasklist-stage', renderCaseTasklist)

router.get('/cases/:dir/task/:taskKey', function (req, res) {
  const meta = loadCaseMeta(req.params.dir)
  if (!meta) return res.status(404).send('Case not found')
  const task = meta.caseData.tasks[req.params.taskKey]
  if (!task) return res.status(404).send('Task not found')
  let stageDecisionGroup = null
  Object.keys(meta.caseData.stages).forEach(function (sk) {
    const s = meta.caseData.stages[sk]
    if ((s.tasks || []).indexOf(req.params.taskKey) !== -1) {
      stageDecisionGroup = meta.caseData.decisionOptions[s.decisionGroup]
    }
  })
  res.render('cases/' + req.params.dir + '/task', {
    caseData: meta.caseData,
    caseDir: req.params.dir,
    taskKey: req.params.taskKey,
    task: task,
    stageDecisionGroup: stageDecisionGroup || { legend: 'Outcome', options: [] }
  })
})

router.post('/cases/:dir/task/:taskKey/save', function (req, res) {
  res.redirect('/cases/' + req.params.dir + '/tasklist-stage')
})

router.post('/cases/:dir/decide', function (req, res) {
  const meta = loadCaseMeta(req.params.dir)
  if (!meta) return res.status(404).send('Case not found')
  const stage = meta.caseData.stages[req.body.stageKey]
  const chosen = (stage.decisions || []).find(function (d) { return d.label === req.body.decision })
  if (chosen && chosen.stageChange) req.session.data.caseStage = chosen.stageChange
  if (chosen && chosen.statusChange) {
    req.session.data[stage.stageStatusField] = chosen.statusChange.status
    req.session.data[stage.stageTagField] = chosen.statusChange.tag
  }
  res.redirect('/cases/' + req.params.dir + '/tasklist-stage')
})

// Generic page route for the copied FRPS-D2 pages (application, calculations, timeline, notes, agreement)
router.get('/cases/:dir/:page', function (req, res) {
  const dir = req.params.dir
  const page = req.params.page
  const filePath = path.join(__dirname, 'views', 'cases', dir, page + '.html')
  if (!fs.existsSync(filePath)) return res.status(404).send('Page not found')
  const meta = loadCaseMeta(dir) || {}
  res.render('cases/' + dir + '/' + page, {
    caseData: meta.caseData || null,
    caseDir: dir,
    firstStageKey: meta.firstStageKey || null
  })
})

router.get('/builder/new/discard', function (req, res) {
  delete req.session.data.builderFlow
  res.redirect('/builder')
})

// ============================================================
// Naming conventions
// ============================================================
//
// Route suffix  Meaning
// -----------   -------
// T1            FRPS-D1_target task route
// T2            FRPS-D2 main case task route
// T2C2          FRPS-D2 linked case (case2) task route
//
// Session key suffix  Meaning
// ------------------  -------
// (none)              Main case (FRPS-D2 application 100300 / D1)
// C2                  Linked case (FRPS-D2 case2, application 100297)

// ============================================================
// Helpers
// ============================================================

function stripEmptyAndNulls(input) {
  if (Array.isArray(input)) {
    return input.filter(value => value !== null && value !== '');
  }
  if (input === null || input === undefined || input === '') {
    return '';
  }
  // A single textarea submits its note as a string — pass it through so the
  // note text is saved (previously this threw, which 500'd the task handler
  // before the status was set whenever a caseworker actually typed a note).
  return input;
}

// Outcome lookup tables — map decision strings to tag CSS class + display status
const REVIEW_OUTCOMES = {
  'Accepted':               { tag: '',                                             status: 'Accepted' },
  'Information requested':  { tag: 'govuk-tag govuk-tag--yellow custom-width-220', status: 'Information requested' },
  'Internal investigation': { tag: 'govuk-tag govuk-tag--yellow custom-width-220', status: 'Internal investigation' },
  'Cannot accept':          { tag: 'govuk-tag govuk-tag--red-status',              status: 'Not accepted' },
};

const AGREEMENT_OUTCOMES = {
  'Confirm':           { tag: '',                                 status: 'Confirmed' },
  "There's a problem": { tag: 'govuk-tag govuk-tag--red-status',  status: "There's a problem" },
};

const TERMINATE_OUTCOMES = {
  'Check complete':           { tag: '',                            status: 'Completed' },
  'Need further information': { tag: 'govuk-tag govuk-tag--yellow', status: 'On hold' },
};

const MONTH5_OUTCOMES = {
  'No action needed':       { tag: '',                                 status: 'No action needed' },
  'Escalate':               { tag: 'govuk-tag govuk-tag--red-status',  status: 'Escalate' },
  'Information requested':  { tag: 'govuk-tag govuk-tag--yellow',      status: 'Information requested' },
  'Cannot accept':          { tag: 'govuk-tag govuk-tag--red-status',  status: 'Cannot accept' },
};

const AMEND_OUTCOMES = {
  'Amendment sent':     { stage: 'amendment_sent', status: 'Amendment sent', tag: 'govuk-tag govuk-tag--blue' },
  'Amendment recinded': { stage: 'review',          status: 'In review',      tag: 'govuk-tag govuk-tag--blue' },
  'Reject':             { stage: 'reject',           status: 'Rejected',       tag: 'govuk-tag govuk-tag--red' },
  'Withdraw':           { stage: 'withdraw',         status: 'Withdrawn',      tag: 'govuk-tag govuk-tag--orange' },
};

const APPROVE_DECISIONS = {
  'Reject':      { stage: 'reject',    status: 'Rejected',             tag: 'govuk-tag govuk-tag--red' },
  'Amend':       { stage: 'amend',     status: 'Amending',             tag: 'govuk-tag govuk-tag--orange' },
  'Return':      { stage: 'return',    status: 'Returned to customer', tag: 'govuk-tag govuk-tag--orange' },
  'Withdraw':    { stage: 'withdraw',  status: 'Withdrawn',            tag: 'govuk-tag govuk-tag--orange' },
  'Put on hold': { stage: 'on-hold',   status: 'On hold',              tag: 'govuk-tag govuk-tag--yellow' },
};

const DEFAULT_OUTCOME = { tag: 'govuk-tag', status: 'Incomplete' };

// Stage progression sequence — index 0 = count 1
const STAGE_SEQUENCE = [
  { stage: 'start',  status: 'Application received', tag: 'govuk-tag govuk-tag--grey' },
  { stage: 'review', status: 'In review',             tag: 'govuk-tag govuk-tag--blue' },
  { stage: 'agree',  status: 'Agreement drafted',     tag: 'govuk-tag govuk-tag--blue' },
  { stage: 'agree2', status: 'Agreement offered',     tag: 'govuk-tag govuk-tag--blue', extras: { AgreeSChecked: 'yes' } },
  { stage: 'pay',    status: 'Agreement accepted',    tag: 'govuk-tag govuk-tag--green' },
];

function setTaskStatus(data, tagKey, statusKey, decision, outcomes) {
  const outcome = outcomes[decision] || DEFAULT_OUTCOME;
  data[tagKey]    = outcome.tag;
  data[statusKey] = outcome.status;
}

// On first visit: saves noteAction + filteredNote.
// On revisit (noteActionKey already set + revisit keys provided): saves filteredNoteKey2 instead.
function handleTaskNote(data, noteActionKey, decisionKey, filteredNoteKey, rawNoteKey, filteredNoteKey2, rawNoteKey2) {
  if (filteredNoteKey2 && data[noteActionKey]) {
    data[filteredNoteKey2] = stripEmptyAndNulls(data[rawNoteKey2]);
  } else {
    data[noteActionKey] = data[decisionKey];
    if (filteredNoteKey) data[filteredNoteKey] = stripEmptyAndNulls(data[rawNoteKey]);
  }
}

// ============================================================
// Route factories
// ============================================================

// opts: { checkedKey?, decisionKey, noteActionKey, tagKey, statusKey,
//         rawNoteKey, filteredNoteKey, rawNoteKey2?, filteredNoteKey2?,
//         outcomes, redirectTo }
function makeTaskRoute(path, opts) {
  router.get(path, function (req, res) {
    const d = req.session.data;
    if (opts.checkedKey) d[opts.checkedKey] = 'yes';
    handleTaskNote(d,
      opts.noteActionKey, opts.decisionKey,
      opts.filteredNoteKey, opts.rawNoteKey,
      opts.filteredNoteKey2 || null, opts.rawNoteKey2 || null
    );
    setTaskStatus(d, opts.tagKey, opts.statusKey, d[opts.decisionKey], opts.outcomes);
    res.redirect(opts.redirectTo);
  });
}

// opts: { decisionKey, approvedKey, agreementStageKey, reviewNoteKey, filteredReviewNoteKey,
//         stageKey, statusKey, tagKey,
//         onApproveRedirect, defaultRedirect, amendRedirect?, returnRedirect? }
function makeApproveRoute(path, opts) {
  router.get(path, function (req, res) {
    const d = req.session.data;
    const decision = d[opts.decisionKey];

    if (decision === 'Approve') {
      d[opts.approvedKey]           = 'yes';
      d[opts.agreementStageKey]     = 'yes';
      d[opts.filteredReviewNoteKey] = stripEmptyAndNulls(d[opts.reviewNoteKey]);
      return res.redirect(opts.onApproveRedirect);
    }

    const outcome = APPROVE_DECISIONS[decision];
    if (outcome) {
      d[opts.stageKey]  = outcome.stage;
      d[opts.statusKey] = outcome.status;
      d[opts.tagKey]    = outcome.tag;
      if (decision === 'Amend' && opts.amendRedirect) {
        d[opts.filteredReviewNoteKey] = stripEmptyAndNulls(d[opts.reviewNoteKey]);
        return res.redirect(opts.amendRedirect);
      }
      if (decision === 'Return' && opts.returnRedirect) {
        d[opts.filteredReviewNoteKey] = stripEmptyAndNulls(d[opts.reviewNoteKey]);
        return res.redirect(opts.returnRedirect);
      }
    }

    res.redirect(opts.defaultRedirect);
  });
}

// opts: { decisionKey, stageKey, statusKey, tagKey, redirectTo }
function makeAmendRoute(path, opts) {
  router.get(path, function (req, res) {
    const d = req.session.data;
    const outcome = AMEND_OUTCOMES[d[opts.decisionKey]];
    if (outcome) {
      d[opts.stageKey]  = outcome.stage;
      d[opts.statusKey] = outcome.status;
      d[opts.tagKey]    = outcome.tag;
    }
    res.redirect(opts.redirectTo);
  });
}

// opts: { decisionKey, rawNoteKey, filteredNoteKey, stageKey, statusKey, tagKey,
//         onSentRedirect, defaultRedirect }
function makeAgreementSentRoute(path, opts) {
  router.get(path, function (req, res) {
    const d = req.session.data;
    switch (d[opts.decisionKey]) {
    case 'Agreement sent':
      d[opts.filteredNoteKey] = stripEmptyAndNulls(d[opts.rawNoteKey]);
      return res.redirect(opts.onSentRedirect);
    case 'Reject':
      d[opts.stageKey]  = 'reject';
      d[opts.statusKey] = 'Rejected';
      d[opts.tagKey]    = 'govuk-tag govuk-tag--red';
      break;
    case 'Withdraw':
      d[opts.stageKey]  = 'withdraw';
      d[opts.statusKey] = 'Withdrawn';
      d[opts.tagKey]    = 'govuk-tag govuk-tag--orange';
      break;
    }
    res.redirect(opts.defaultRedirect);
  });
}

// opts: { stageCountKey, stageKey, statusKey, tagKey, firstRedirect, tasklistRedirect }
// firstRedirect is used on count==1 (e.g. back to caselist); defaults to tasklistRedirect.
function makeStageRoute(path, opts) {
  router.get(path, function (req, res) {
    const d = req.session.data;
    d[opts.stageCountKey] = (d[opts.stageCountKey] || 0) + 1;
    const s = STAGE_SEQUENCE[d[opts.stageCountKey] - 1] || STAGE_SEQUENCE[0];

    d[opts.stageKey]  = s.stage;
    d[opts.statusKey] = s.status;
    d[opts.tagKey]    = s.tag;
    if (s.extras) Object.assign(d, s.extras);

    const isFirst = d[opts.stageCountKey] === 1;
    res.redirect(isFirst ? (opts.firstRedirect || opts.tasklistRedirect) : opts.tasklistRedirect);
  });
}


// ============================================================
// FRPS-D1_target routes
// ============================================================

// --- Approval/rejection ---

makeApproveRoute('/app-approve1', {
  decisionKey:           'decision1',
  approvedKey:           'caseApproved',
  agreementStageKey:     'agreementStage',
  reviewNoteKey:         'reviewNote',
  filteredReviewNoteKey: 'filteredReviewNote',
  stageKey:              'caseStage',
  statusKey:             'caseStatus',
  tagKey:                'caseStatusTag',
  onApproveRedirect:     '/tasklistStage1',
  defaultRedirect:       '/FRPS-D1_target/tasklist-stage',
});

// --- State reset ---

router.get('/resume1', function (req, res) {
  // Returns case to 'In review' after a pause or rejection reopen
  req.session.data.caseStage     = 'review';
  req.session.data.caseStatus    = 'In review';
  req.session.data.caseStatusTag = 'govuk-tag govuk-tag--blue';
  res.redirect('/FRPS-D1_target/tasklist-stage');
});

// --- Agreement sent ---

makeAgreementSentRoute('/aggSent1', {
  decisionKey:     'decisionAg',
  rawNoteKey:      'moreDetail2',
  filteredNoteKey: 'filteredAggNote',
  stageKey:        'caseStage',
  statusKey:       'caseStatus',
  tagKey:          'caseStatusTag',
  onSentRedirect:  '/tasklistStage1',
  defaultRedirect: '/FRPS-D1_target/tasklist-stage',
});

// --- Task review routes ---

const D1T = '/FRPS-D1_target/tasklist-stage';

makeTaskRoute('/task1T1', {
  checkedKey:       'detailsChecked',
  decisionKey:      'decisionTask1',
  noteActionKey:    'noteActionTask1',
  tagKey:           'detailsTag',
  statusKey:        'detailsStatus',
  rawNoteKey:       'task1Note',
  filteredNoteKey:  'filteredNote1',
  outcomes:         REVIEW_OUTCOMES,
  redirectTo:       D1T,
});

makeTaskRoute('/task2T1', {
  checkedKey:       'detailsChecked',
  decisionKey:      'decisionTask2',
  noteActionKey:    'noteActionTask2',
  tagKey:           'calcsTag',
  statusKey:        'calcsStatus',
  rawNoteKey:       'task2Note',
  filteredNoteKey:  'filteredNote2',
  outcomes:         REVIEW_OUTCOMES,
  redirectTo:       D1T,
});

makeTaskRoute('/task2fT1', {
  checkedKey:       'detailsChecked',
  decisionKey:      'decisionTask2f',
  noteActionKey:    'noteActionTask2f',
  tagKey:           'calcsTag',
  statusKey:        'calcsStatus',
  rawNoteKey:       'task2Note',
  filteredNoteKey:  'filteredNote2',
  outcomes:         REVIEW_OUTCOMES,
  redirectTo:       D1T,
});

makeTaskRoute('/task3T1', {
  checkedKey:       'detailsChecked',
  decisionKey:      'decisionTask3',
  noteActionKey:    'noteActionTask3',
  tagKey:           'sssiTag',
  statusKey:        'sssiStatus',
  rawNoteKey:       'task3Note',
  filteredNoteKey:  'filteredNote3',
  outcomes:         REVIEW_OUTCOMES,
  redirectTo:       D1T,
});

makeTaskRoute('/task4T1', {
  checkedKey:       'detailsChecked',
  decisionKey:      'decisionTask4',
  noteActionKey:    'noteActionTask4',
  tagKey:           'samTag',
  statusKey:        'samStatus',
  rawNoteKey:       'task4Note',
  filteredNoteKey:  'filteredNote4',
  outcomes:         REVIEW_OUTCOMES,
  redirectTo:       D1T,
});

makeTaskRoute('/task5T1', {
  checkedKey:       'detailsChecked',
  decisionKey:      'decisionTask5',
  noteActionKey:    'noteActionTask5',
  tagKey:           'paymentTag',
  statusKey:        'paymentStatus',
  rawNoteKey:       'task5Note',
  filteredNoteKey:  'filteredNote5',
  outcomes:         REVIEW_OUTCOMES,
  redirectTo:       D1T,
});

makeTaskRoute('/task6T1', {
  checkedKey:       'detailsChecked',
  decisionKey:      'decisionTask6',
  noteActionKey:    'noteActionTask6',
  tagKey:           'budgetTag',
  statusKey:        'budgetStatus',
  rawNoteKey:       'task6Note',
  filteredNoteKey:  'filteredNote6',
  outcomes:         REVIEW_OUTCOMES,
  redirectTo:       D1T,
});

// --- Case assignment ---

router.get('/caselistTeam1', function (req, res) {
  // Marks case as assigned and returns to caselist
  req.session.data.caseAssigned = 'yes';
  res.redirect('/FRPS-D1_target/caselist');
});

router.get('/setUserFo1', function (req, res) {
  // Assigns finance officer role for D1 case
  req.session.data.financeOfficer = 'yes';
  res.redirect('/FRPS-D1_target/tasklist-stage');
});

router.get('/agreementStage1', function (req, res) {
  // Unlocks the agreement tab in the D1 navigation
  req.session.data.agreementStage = 'yes';
  res.redirect('/FRPS-D1_target/caselist');
});

router.get('/readMoreT1', function (req, res) {
  // "read full text" on the D1 notes page — expands the truncated note and
  // returns to the notes tab.
  req.session.data.readMore = 'Yes';
  res.redirect('/FRPS-D1_target/notes');
});

// --- Agreement task routes ---

// Note: original task1AgT1 had a bug — noteActionAgreeTask1 was set from decisionTask1 (wrong key). Fixed here.
makeTaskRoute('/task1AgT1', {
  checkedKey:       'AgreeChecked',
  decisionKey:      'decisionAgreeTask1',
  noteActionKey:    'noteActionAgreeTask1',
  tagKey:           'agreeTag',
  statusKey:        'agreeStatus',
  rawNoteKey:       'task1ANote',
  filteredNoteKey:  'filteredNote1A',
  outcomes:         AGREEMENT_OUTCOMES,
  redirectTo:       D1T,
});

makeTaskRoute('/task2AgT1', {
  decisionKey:      'decisionAgreeTask2',
  noteActionKey:    'noteActionAgreeTask2',
  tagKey:           'agreeSTag',
  statusKey:        'agreeSStatus',
  rawNoteKey:       'task2ANote',
  filteredNoteKey:  'filteredNote2A',
  outcomes:         AGREEMENT_OUTCOMES,
  redirectTo:       D1T,
});

// --- Agreement signing ---

router.get('/setAgreeSign1', function (req, res) {
  // Records customer signature and advances D1 case status
  req.session.data.caseStatus = 'Agreement accepted';
  res.redirect('/tasklistStage1');
});

// --- Stage progression ---

makeStageRoute('/tasklistStage1', {
  stageCountKey:    'stageCount',
  stageKey:         'caseStage',
  statusKey:        'caseStatus',
  tagKey:           'caseStatusTag',
  firstRedirect:    '/FRPS-D1_target/caselist',
  tasklistRedirect: '/FRPS-D1_target/tasklist-stage',
});


// ============================================================
// FRPS-D2 routes
// ============================================================

// --- Approval/rejection ---

makeApproveRoute('/app-approve2', {
  decisionKey:           'decision1',
  approvedKey:           'caseApproved',
  agreementStageKey:     'agreementStage',
  reviewNoteKey:         'reviewNote',
  filteredReviewNoteKey: 'filteredReviewNote',
  stageKey:              'caseStage',
  statusKey:             'caseStatus',
  tagKey:                'caseStatusTag',
  onApproveRedirect:     '/tasklistStage2',
  amendRedirect:         '/FRPS-D2/amend-confirm',
  returnRedirect:        '/FRPS-D2/return-confirm',
  defaultRedirect:       '/FRPS-D2/tasklist-stage',
});

// --- State resets ---

router.get('/resume2', function (req, res) {
  // Returns D2 case to 'In review' after a pause or rejection reopen
  req.session.data.caseStage     = 'review';
  req.session.data.caseStatus    = 'In review';
  req.session.data.caseStatusTag = 'govuk-tag govuk-tag--blue';
  res.redirect('/FRPS-D2/tasklist-stage');
});

router.get('/amendReturn1', function (req, res) {
  // Cancels amend/return flow and restores D2 case to 'In review'
  req.session.data.caseStage     = 'review';
  req.session.data.caseStatus    = 'In review';
  req.session.data.caseStatusTag = 'govuk-tag govuk-tag--blue';
  res.redirect('/FRPS-D2/tasklist-stage');
});

// --- Confirmation gates ---

router.get('/returnConf1', function (req, res) {
  // Proceeds with return if confirmed, otherwise cancels back to tasklist
  if (req.session.data.rConf === 'yes') {
    res.redirect('/FRPS-D2/tasklist-stage');
  } else {
    res.redirect('/amendReturn1');
  }
});

router.get('/amendConf1', function (req, res) {
  // Proceeds with amendment if confirmed, otherwise cancels back to tasklist
  if (req.session.data.aConf === 'yes') {
    res.redirect('/FRPS-D2/tasklist-stage');
  } else {
    res.redirect('/amendReturn1');
  }
});

// --- Amendment flow ---

makeAmendRoute('/amend1', {
  decisionKey: 'decisionAm',
  stageKey:    'caseStage',
  statusKey:   'caseStatus',
  tagKey:      'caseStatusTag',
  redirectTo:  '/FRPS-D2/tasklist-stage',
});

router.get('/amend2', function (req, res) {
  // Closes D2 case via amendment submission
  req.session.data.caseStage     = 'amendment_submitted';
  req.session.data.caseStatus    = 'Case close by amendment';
  req.session.data.caseStatusTag = 'govuk-tag govuk-tag--orange';
  res.redirect('/FRPS-D2/tasklist-stage');
});

// --- Agreement sent ---

makeAgreementSentRoute('/aggSent2', {
  decisionKey:     'decisionAg',
  rawNoteKey:      'agreeNote',
  filteredNoteKey: 'filteredAggNote',
  stageKey:        'caseStage',
  statusKey:       'caseStatus',
  tagKey:          'caseStatusTag',
  onSentRedirect:  '/tasklistStage2',
  defaultRedirect: '/FRPS-D2/tasklist-stage',
});

// --- Task review routes ---

const D2T = '/FRPS-D2/tasklist-stage';

makeTaskRoute('/task1T2', {
  checkedKey:        'detailsChecked',
  decisionKey:       'decisionTask1',
  noteActionKey:     'noteActionTask1',
  tagKey:            'detailsTag',
  statusKey:         'detailsStatus',
  rawNoteKey:        'task1Note',
  filteredNoteKey:   'filteredNote1',
  rawNoteKey2:       'task1Note2',
  filteredNoteKey2:  'filteredNote1_2',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2T,
});

makeTaskRoute('/task2T2', {
  checkedKey:        'detailsChecked',
  decisionKey:       'decisionTask2',
  noteActionKey:     'noteActionTask2',
  tagKey:            'calcsTag',
  statusKey:         'calcsStatus',
  rawNoteKey:        'task2Note',
  filteredNoteKey:   'filteredNote2',
  rawNoteKey2:       'task2Note2',
  filteredNoteKey2:  'filteredNote2_2',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2T,
});

makeTaskRoute('/task2fT2', {
  checkedKey:        'detailsChecked',
  decisionKey:       'decisionTask2f',
  noteActionKey:     'noteActionTask2f',
  tagKey:            'calcsTag',
  statusKey:         'calcsStatus',
  rawNoteKey:        'task2fNote',
  filteredNoteKey:   'filteredNote2f',
  rawNoteKey2:       'task2fNote2',
  filteredNoteKey2:  'filteredNote2f_2',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2T,
});

makeTaskRoute('/task3T2', {
  checkedKey:        'detailsChecked',
  decisionKey:       'decisionTask3',
  noteActionKey:     'noteActionTask3',
  tagKey:            'sssiTag',
  statusKey:         'sssiStatus',
  rawNoteKey:        'task3Note',
  filteredNoteKey:   'filteredNote3',
  rawNoteKey2:       'task3Note2',
  filteredNoteKey2:  'filteredNote3_2',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2T,
});

makeTaskRoute('/task4T2', {
  checkedKey:        'detailsChecked',
  decisionKey:       'decisionTask4',
  noteActionKey:     'noteActionTask4',
  tagKey:            'samTag',
  statusKey:         'samStatus',
  rawNoteKey:        'task4Note',
  filteredNoteKey:   'filteredNote4',
  rawNoteKey2:       'task4Note2',
  filteredNoteKey2:  'filteredNote4_2',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2T,
});

makeTaskRoute('/task5T2', {
  checkedKey:        'detailsChecked',
  decisionKey:       'decisionTask5',
  noteActionKey:     'noteActionTask5',
  tagKey:            'paymentTag',
  statusKey:         'paymentStatus',
  rawNoteKey:        'task5Note',
  filteredNoteKey:   'filteredNote5',
  rawNoteKey2:       'task5Note2',
  filteredNoteKey2:  'filteredNote5_2',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2T,
});

makeTaskRoute('/task6T2', {
  checkedKey:        'detailsChecked',
  decisionKey:       'decisionTask6',
  noteActionKey:     'noteActionTask6',
  tagKey:            'budgetTag',
  statusKey:         'budgetStatus',
  rawNoteKey:        'task6Note',
  filteredNoteKey:   'filteredNote6',
  rawNoteKey2:       'task6Note2',
  filteredNoteKey2:  'filteredNote6_2',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2T,
});

// --- Case assignment ---

router.get('/caselistTeam2', function (req, res) {
  // Marks D2 case as assigned and returns to caselist
  req.session.data.caseAssigned = 'yes';
  res.redirect('/FRPS-D2/caselist');
});

router.get('/setUserFo2', function (req, res) {
  // Assigns finance officer role for D2 case
  req.session.data.financeOfficer = 'yes';
  res.redirect('/FRPS-D2/tasklist-stage');
});

// --- Amendment task routes ---

makeTaskRoute('/task1T2Am', {
  decisionKey:      'decisionTaskAm1',
  noteActionKey:    'noteActionTaskAm1',
  tagKey:           'amend1Tag',
  statusKey:        'amend1Status',
  rawNoteKey:       'task1AmNote',
  filteredNoteKey:  'filteredNoteAm1',
  outcomes:         AGREEMENT_OUTCOMES,
  redirectTo:       D2T,
});

makeTaskRoute('/task2T2Am', {
  decisionKey:      'decisionTaskAm2',
  noteActionKey:    'noteActionTaskAm2',
  tagKey:           'amend2Tag',
  statusKey:        'amend2Status',
  rawNoteKey:       'taskAm2Note',
  filteredNoteKey:  'filteredNoteAm2',
  outcomes:         AGREEMENT_OUTCOMES,
  redirectTo:       D2T,
});

makeTaskRoute('/task3T2Am', {
  decisionKey:      'decisionTaskAm3',
  noteActionKey:    'noteActionTaskAm3',
  tagKey:           'amend3Tag',
  statusKey:        'amend3Status',
  rawNoteKey:       'task3AmNote',
  filteredNoteKey:  'filteredNoteAm3',
  outcomes:         AGREEMENT_OUTCOMES,
  redirectTo:       D2T,
});

// --- Agreement progression ---

router.get('/agreementStage2', function (req, res) {
  // Unlocks the agreement tab in the D2 navigation
  req.session.data.agreementStage = 'yes';
  res.redirect('/FRPS-D2/caselist');
});

// --- Agreement task routes ---

makeTaskRoute('/task1AgT2', {
  checkedKey:        'AgreeChecked',
  decisionKey:       'decisionAgreeTask1',
  noteActionKey:     'noteActionAgreeTask1',
  tagKey:            'agreeTag',
  statusKey:         'agreeStatus',
  rawNoteKey:        'task1ANote',
  filteredNoteKey:   'filteredNote1A',
  rawNoteKey2:       'task1ANote2',
  filteredNoteKey2:  'filteredNote1A_2',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2T,
});

makeTaskRoute('/task2AgT2', {
  decisionKey:       'decisionAgreeTask2',
  noteActionKey:     'noteActionAgreeTask2',
  tagKey:            'agreeSTag',
  statusKey:         'agreeSStatus',
  rawNoteKey:        'task2ANote',
  filteredNoteKey:   'filteredNote2A',
  rawNoteKey2:       'task2ANote2',
  filteredNoteKey2:  'filteredNote2A_2',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2T,
});

// --- Agreement signing ---

router.get('/setAgreeSign2', function (req, res) {
  // Records customer signature and advances D2 case status
  req.session.data.caseStatus = 'Agreement accepted';
  res.redirect('/tasklistStage2');
});

// --- Stage progression ---

// D2 does not redirect to caselist on count==1 — firstRedirect matches tasklistRedirect
makeStageRoute('/tasklistStage2', {
  stageCountKey:    'stageCount',
  stageKey:         'caseStage',
  statusKey:        'caseStatus',
  tagKey:           'caseStatusTag',
  firstRedirect:    '/FRPS-D2/tasklist-stage',
  tasklistRedirect: '/FRPS-D2/tasklist-stage',
});

// --- 5-month checks ---

router.get('/5month1', function (req, res) {
  // Transitions D2 case into the 5-month check phase
  req.session.data.caseStatus = '5 month checks';
  req.session.data.caseStage  = '5month';
  res.redirect('/FRPS-D2/tasklist-stage');
});

makeTaskRoute('/task5m1', {
  decisionKey:       'decisionTask1m',
  noteActionKey:     'noteActionTask1m',
  tagKey:            'month5_1Tag',
  statusKey:         'month5_1Status',
  rawNoteKey:        'task1mNote',
  filteredNoteKey:   'filteredNote1m',
  rawNoteKey2:       'task1mNote2',
  filteredNoteKey2:  'filteredNote1m_2',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2T,
});

makeTaskRoute('/task5m2', {
  decisionKey:       'decisionTask2m',
  noteActionKey:     'noteActionTask2m',
  tagKey:            'month5_2Tag',
  statusKey:         'month5_2Status',
  rawNoteKey:        'task2mNote',
  filteredNoteKey:   'filteredNote2m',
  rawNoteKey2:       'task2mNote2',
  filteredNoteKey2:  'filteredNote2m_2',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2T,
});

makeTaskRoute('/task5m3', {
  decisionKey:       'decisionTask3m',
  noteActionKey:     'noteActionTask3m',
  tagKey:            'month5_3Tag',
  statusKey:         'month5_3Status',
  rawNoteKey:        'task3mNote',
  filteredNoteKey:   'filteredNote3m',
  rawNoteKey2:       'task3mNote2',
  filteredNoteKey2:  'filteredNote3m_2',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2T,
});

makeTaskRoute('/task5m4', {
  decisionKey:       'decisionTask4m',
  noteActionKey:     'noteActionTask4m',
  tagKey:            'month5_4Tag',
  statusKey:         'month5_4Status',
  rawNoteKey:        'task4mNote',
  filteredNoteKey:   'filteredNote4m',
  rawNoteKey2:       'task4mNote2',
  filteredNoteKey2:  'filteredNote4m_2',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2T,
});

makeTaskRoute('/task5m5', {
  decisionKey:       'decisionTask5m',
  noteActionKey:     'noteActionTask5m',
  tagKey:            'month5_5Tag',
  statusKey:         'month5_5Status',
  rawNoteKey:        'task5mNote',
  filteredNoteKey:   'filteredNote5m',
  rawNoteKey2:       'task5mNote2',
  filteredNoteKey2:  'filteredNote5m_2',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2T,
});

makeTaskRoute('/task5m6', {
  decisionKey:       'decisionTask6m',
  noteActionKey:     'noteActionTask6m',
  tagKey:            'month5_6Tag',
  statusKey:         'month5_6Status',
  rawNoteKey:        'task6mNote',
  filteredNoteKey:   'filteredNote6m',
  rawNoteKey2:       'task6mNote2',
  filteredNoteKey2:  'filteredNote6m_2',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2T,
});

// --- Utility routes ---

router.get('/calcs1', function (req, res) {
  // Triggers recalculation flag and redirects to calculations page
  req.session.data.recalc = 'yes';
  res.redirect('/FRPS-D2/calculations2');
});

router.get('/caselink1', function (req, res) {
  // Reveals linked case panel on the D2 caselist
  req.session.data.showLinks = 'yes';
  res.redirect('/FRPS-D2/caselist');
});

router.get('/setLinked1', function (req, res) {
  // Marks the linked case as active, enabling case2 navigation
  req.session.data.linkedCase = 'yes';
  res.redirect('/FRPS-D2/caselist');
});

router.get('/largeCase1', function (req, res) {
  // Sets the largeCase flag so the case-nav swaps in application-new and calculations-new,
  // then forwards to /tasklistStage2C2 to advance case2 to its next stage
  req.session.data.largeCase = 'yes';
  res.redirect('/tasklistStage2C2');
});

router.get('/largeCase2', function (req, res) {
  // Sets the largeCase flag to 'new2' so the case-nav swaps in application-new2 and
  // calculations-new2, then forwards to /tasklistStage2C2 to advance case2.
  req.session.data.largeCase = 'new2';
  res.redirect('/tasklistStage2C2');
});

router.get('/smallApplication', function (req, res) {
  // Small application: clears any large-case flag so the case-nav uses the default
  // application + calculations2 templates, then drops the user on the case2 tasklist
  // (same destination as the D2 WIP link on the index).
  req.session.data.largeCase = false;
  res.redirect('/tasklistStage2C2');
});

router.get('/mediumApplication', function (req, res) {
  // Medium application: routes case-nav to application-new and calculations-new (11 parcels).
  req.session.data.largeCase = 'yes';
  res.redirect('/tasklistStage2C2');
});

router.get('/largeApplication', function (req, res) {
  // Large application: routes case-nav to application-new2 and calculations-new2 (101 parcels).
  req.session.data.largeCase = 'new2';
  res.redirect('/tasklistStage2C2');
});

router.get('/realApplication', function (req, res) {
  // Real application: Golden Grange case (15 parcels, real data from
  // fg-cw-frontend export). Sits in its own /FRPS-D2/caseReal/ folder with its
  // own nav include and context strip, so we forward to /tasklistStageReal
  // rather than the shared case2 tasklist.
  req.session.data.largeCase = 'real';
  // Default Calculations variant — per-action SSSI / HEFER (calculations-new).
  req.session.data.realCalcVariant = 'new';
  res.redirect('/tasklistStageReal');
});

router.get('/realApplication2', function (req, res) {
  // Same Golden Grange case, but the caseReal nav's Calculations tab now
  // resolves to calculations-new2 (parcel-level SSSI / HEFER variant).
  req.session.data.largeCase = 'real';
  req.session.data.realCalcVariant = 'new2';
  res.redirect('/tasklistStageReal');
});

router.get('/realAgreement', function (req, res) {
  // Jump straight into Golden Grange with a live agreement (caseStageReal = 'pay').
  // From here the user can hit "Terminate" to walk through the revised termination
  // content (FGP-1010): tasklist-stage 'pay' / 'pending-termination' / 'terminate'
  // branches, terminate-cancel, terminate-confirm, end-terminate, task-1Tr, task-2Tr.
  req.session.data.largeCase = 'real';
  req.session.data.realCalcVariant = 'new';
  req.session.data.caseStageReal = 'pay';
  req.session.data.caseStatusReal = 'Live';
  res.redirect('/FRPS-D2/caseReal/tasklist-stage');
});


// Map calc page URLs to their per-page filter key (matches the `from` value in each page's filter form)
const calcPageKeys = {
  '/FRPS-D2/calculations-new':       'main-new',
  '/FRPS-D2/calculations-old':       'main-old',
  '/FRPS-D2/case2/calculations-new':  'case2-new',
  '/FRPS-D2/case2/calculations-new2': 'case2-new2',
  '/FRPS-D2/case2/calculations-mid2': 'case2-mid2',
  '/FRPS-D2/case2/calculations-old':  'case2-old',
  '/FRPS-D2/case2/calculations-old2': 'case2-old2',
  '/FRPS-D2/caseReal/calculations-new':  'caseReal',
  '/FRPS-D2/caseReal/calculations-new2': 'caseRealNew2',
  '/FRPS-D2/caseReal/calculations-mid':  'caseRealMid',
  '/FRPS-D2/caseReal/calculations-old':  'caseRealOld',
  '/Grasslands/caseGrass/calculations-new':  'caseGrass',
  '/Grasslands/caseGrass/calculations-new2': 'caseGrassNew2',
  '/Grasslands/caseGrass/calculations-mid':  'caseGrassMid',
  '/Grasslands/caseGrass/calculations-old':  'caseGrassOld',
  '/GrassMVP/caseMVP/calculations-new':  'caseMVP',
  '/GrassMVP/caseMVP/calculations-new2': 'caseMVPNew2',
  '/GrassMVP/caseMVP/calculations-mid':  'caseMVPMid',
  '/GrassMVP/caseMVP/calculations-old':  'caseMVPOld',
};

// Before rendering any calc page, swap in that page's own filter state so settings on one page
// don't leak into another. The kit's autoStoreData has already copied session.data onto
// res.locals.data (which is what templates read as `data`), so we must update BOTH the session
// (for persistence) and res.locals.data (for this render).
router.use((req, res, next) => {
  const key = calcPageKeys[req.path];
  if (key) {
    req.session.data.calcFilters = req.session.data.calcFilters || {};
    const f = req.session.data.calcFilters[key] || {};
    // caseMVP's calculations-new filters client-side (checkbox panel), so it must
    // always render the full list — never let a stale server-side filter hide checks.
    const clientFiltered = (key === 'caseMVP');
    const fails   = clientFiltered ? false : (f.fails   || false);
    const changes = clientFiltered ? false : (f.changes || false);
    const sssi    = clientFiltered ? false : (f.sssi    || false);
    const hefer   = clientFiltered ? false : (f.hefer   || false);
    req.session.data.showFailsOnly   = fails;
    req.session.data.showChangesOnly = changes;
    req.session.data.showSssiOnly    = sssi;
    req.session.data.showHeferOnly   = hefer;
    if (res.locals && res.locals.data) {
      res.locals.data.showFailsOnly   = fails;
      res.locals.data.showChangesOnly = changes;
      res.locals.data.showSssiOnly    = sssi;
      res.locals.data.showHeferOnly   = hefer;
    }
  }
  next();
});

router.get('/largeCalcFilter', function (req, res) {
  // Filter handler for the large-case calculations pages (new and old, top and case2).
  // The destination page is taken from `sort` (the Run date dropdown — its option
  // values are page keys, mirroring the version history). If the user picks a
  // different version, the chosen filter is applied to THAT version's slot and
  // the redirect goes there. Falls back to `from` if `sort` isn't a page key.
  const targets = {
    'main-new':  '/FRPS-D2/calculations-new',
    'main-old':  '/FRPS-D2/calculations-old',
    'case2-new': '/FRPS-D2/case2/calculations-new',
    'case2-new2': '/FRPS-D2/case2/calculations-new2',
    'case2-mid2': '/FRPS-D2/case2/calculations-mid2',
    'case2-old': '/FRPS-D2/case2/calculations-old',
    'case2-old2': '/FRPS-D2/case2/calculations-old2',
    'caseReal':     '/FRPS-D2/caseReal/calculations-new',
    'caseRealNew2': '/FRPS-D2/caseReal/calculations-new2',
    'caseRealMid':  '/FRPS-D2/caseReal/calculations-mid',
    'caseRealOld':  '/FRPS-D2/caseReal/calculations-old',
    'caseGrass':     '/Grasslands/caseGrass/calculations-new',
    'caseGrassNew2': '/Grasslands/caseGrass/calculations-new2',
    'caseGrassMid':  '/Grasslands/caseGrass/calculations-mid',
    'caseGrassOld':  '/Grasslands/caseGrass/calculations-old',
    'caseMVP':     '/GrassMVP/caseMVP/calculations-new',
    'caseMVPNew2': '/GrassMVP/caseMVP/calculations-new2',
    'caseMVPMid':  '/GrassMVP/caseMVP/calculations-mid',
    'caseMVPOld':  '/GrassMVP/caseMVP/calculations-old',
  };
  const filter = req.query.filter;
  const dest   = targets[req.query.sort] ? req.query.sort : req.query.from;
  req.session.data.calcFilters = req.session.data.calcFilters || {};
  const entry = { fails: false, changes: false, sssi: false, hefer: false };
  if (filter === 'fails')   entry.fails   = 'yes';
  if (filter === 'changes') entry.changes = 'yes';
  if (filter === 'sssi')    entry.sssi    = 'yes';
  if (filter === 'hefer')   entry.hefer   = 'yes';
  req.session.data.calcFilters[dest] = entry;
  // Reflect on the legacy globals so the upcoming redirect renders correctly even before
  // the per-page middleware fires.
  req.session.data.showFailsOnly   = entry.fails;
  req.session.data.showChangesOnly = entry.changes;
  req.session.data.showSssiOnly    = entry.sssi;
  req.session.data.showHeferOnly   = entry.hefer;
  res.redirect(targets[dest] || '/FRPS-D2/calculations-new');
});

router.get('/setPay1', function (req, res) {
  // Advances linked case to payment stage from the main case
  req.session.data.caseStageC2 = 'pay';
  res.redirect('/FRPS-D2/case2/tasklist-stage');
});


// ============================================================
// FRPS-D2/case2 routes
// ============================================================

// --- Case initialisation ---

router.get('/case2-1', function (req, res) {
  // Creates the linked case record and returns to caselist
  req.session.data.case297 = 'yes';
  res.redirect('/FRPS-D2/caselist');
});

router.get('/case100297', function (req, res) {
  // Opens the linked case in 'return' stage (initial entry point)
  req.session.data.caseStageC2 = 'return';
  res.redirect('/FRPS-D2/case2/tasklist-stage');
});

// --- Approval/rejection ---

makeApproveRoute('/app-approve2C2', {
  decisionKey:           'decision1C2',
  approvedKey:           'caseApprovedC2',
  agreementStageKey:     'agreementStageC2',
  reviewNoteKey:         'reviewNoteC2',
  filteredReviewNoteKey: 'filteredReviewNoteC2',
  stageKey:              'caseStageC2',
  statusKey:             'caseStatusC2',
  tagKey:                'caseStatusTagC2',
  onApproveRedirect:     '/tasklistStage2C2',
  amendRedirect:         '/FRPS-D2/case2/amend-confirm',
  returnRedirect:        '/FRPS-D2/case2/return-confirm',
  defaultRedirect:       '/FRPS-D2/case2/tasklist-stage',
});

// --- State resets ---

router.get('/resume2C2', function (req, res) {
  // Returns case2 to 'In review' after a pause or rejection reopen
  req.session.data.caseStageC2     = 'review';
  req.session.data.caseStatusC2    = 'In review';
  req.session.data.caseStatusTagC2 = 'govuk-tag govuk-tag--blue';
  res.redirect('/FRPS-D2/case2/tasklist-stage');
});

router.get('/amendReturn1C2', function (req, res) {
  // Cancels amend/return flow and restores case2 to 'In review'
  req.session.data.caseStageC2     = 'review';
  req.session.data.caseStatusC2    = 'In review';
  req.session.data.caseStatusTagC2 = 'govuk-tag govuk-tag--blue';
  res.redirect('/FRPS-D2/case2/tasklist-stage');
});

// --- Confirmation gates ---

router.get('/returnConf1C2', function (req, res) {
  // Proceeds with return if confirmed, otherwise cancels back to tasklist
  if (req.session.data.rConfC2 === 'yes') {
    res.redirect('/FRPS-D2/case2/tasklist-stage');
  } else {
    res.redirect('/amendReturn1C2');
  }
});

router.get('/terminateConf1C2', function (req, res) {
  // Finalises termination if confirmed, otherwise leaves case2 stage unchanged
  if (req.session.data.tConfC2 === 'yes') {
    req.session.data.caseStageC2     = 'terminate';
    req.session.data.caseStatusC2    = 'Terminated';
    req.session.data.caseStatusTagC2 = 'govuk-tag govuk-tag--red';
  }
  res.redirect('/FRPS-D2/case2/tasklist-stage');
});

router.get('/amendConf1C2', function (req, res) {
  // Proceeds with amendment if confirmed, otherwise cancels back to tasklist
  if (req.session.data.aConfC2 === 'yes') {
    res.redirect('/FRPS-D2/case2/tasklist-stage');
  } else {
    res.redirect('/amendReturn1C2');
  }
});

// --- Amendment flow ---

makeAmendRoute('/amend1C2', {
  decisionKey: 'decisionAmC2',
  stageKey:    'caseStageC2',
  statusKey:   'caseStatusC2',
  tagKey:      'caseStatusTagC2',
  redirectTo:  '/FRPS-D2/case2/tasklist-stage',
});

router.get('/amend2C2', function (req, res) {
  // Closes case2 via amendment submission
  req.session.data.caseStageC2     = 'amendment_submitted';
  req.session.data.caseStatusC2    = 'Case close by amendment';
  req.session.data.caseStatusTagC2 = 'govuk-tag govuk-tag--orange';
  res.redirect('/FRPS-D2/case2/tasklist-stage');
});

// --- Agreement sent ---

makeAgreementSentRoute('/aggSent2C2', {
  decisionKey:     'decisionAgC2',
  rawNoteKey:      'agreeNoteC2',
  filteredNoteKey: 'filteredAggNoteC2',
  stageKey:        'caseStageC2',
  statusKey:       'caseStatusC2',
  tagKey:          'caseStatusTagC2',
  onSentRedirect:  '/tasklistStage2C2',
  defaultRedirect: '/FRPS-D2/case2/tasklist-stage',
});

// --- Termination flow ---

router.get('/terminate1C2', function (req, res) {
  // Begins termination process for case2
  req.session.data.caseStageC2     = 'pending-termination';
  req.session.data.caseStatusC2    = 'Preparing to terminate';
  req.session.data.caseStatusTagC2 = 'govuk-tag govuk-tag--orange';
  res.redirect('/FRPS-D2/case2/tasklist-stage');
});

router.get('/terminatePrepC2', function (req, res) {
  // Routes termination preparation outcome: confirm page, end process, or default
  const d = req.session.data;
  switch (d.decisionTrC2) {
  case 'Terminate agreement':
    d.filteredTrNoteC2 = stripEmptyAndNulls(d.terminateNoteC2);
    return res.redirect('/FRPS-D2/case2/terminate-confirm');
  case 'End termination process':
    d.caseStageC2     = 'pay';
    d.caseStatusC2    = 'Agreement accepted';
    d.caseStatusTagC2 = 'govuk-tag govuk-tag--green';
    return res.redirect('/FRPS-D2/case2/tasklist-stage');
  }
  res.redirect('/FRPS-D2/case2/tasklist-stage');
});

// --- Termination task routes ---

const D2C2T = '/FRPS-D2/case2/tasklist-stage';

// Note: original task1TrT2C2 default branch used wrong keys (terminateTagC2/terminateStatusC2). Fixed to terminate1TagC2/terminate1StatusC2.
makeTaskRoute('/task1TrT2C2', {
  checkedKey:        'terminateCheckedC2',
  decisionKey:       'decisionTerminateTask1C2',
  noteActionKey:     'noteActionTerminateTask1C2',
  tagKey:            'terminate1TagC2',
  statusKey:         'terminate1StatusC2',
  rawNoteKey:        'task1TrNoteC2',
  filteredNoteKey:   'filteredNote1TrC2',
  rawNoteKey2:       'task1TrNote2C2',
  filteredNoteKey2:  'filteredNote1Tr_2C2',
  outcomes:          TERMINATE_OUTCOMES,
  redirectTo:        D2C2T,
});

makeTaskRoute('/task2TrT2C2', {
  decisionKey:       'decisionTerminateTask2C2',
  noteActionKey:     'noteActionTerminateTask2C2',
  tagKey:            'terminate2TagC2',
  statusKey:         'terminate2StatusC2',
  rawNoteKey:        'task2TrNoteC2',
  filteredNoteKey:   'filteredNote2TrC2',
  rawNoteKey2:       'task2TrNote2C2',
  filteredNoteKey2:  'filteredNote2Tr_2C2',
  outcomes:          TERMINATE_OUTCOMES,
  redirectTo:        D2C2T,
});

// --- Task review routes ---

// Note: task5T2C2 and task6T2C2 use 'detailsChecked' (not detailsCheckedC2) — preserved from original.
makeTaskRoute('/task1T2C2', {
  checkedKey:        'detailsCheckedC2',
  decisionKey:       'decisionTask1C2',
  noteActionKey:     'noteActionTask1C2',
  tagKey:            'detailsTagC2',
  statusKey:         'detailsStatusC2',
  rawNoteKey:        'task1NoteC2',
  filteredNoteKey:   'filteredNote1C2',
  rawNoteKey2:       'task1Note2C2',
  filteredNoteKey2:  'filteredNote1_2C2',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2C2T,
});

makeTaskRoute('/task2T2C2', {
  checkedKey:        'detailsCheckedC2',
  decisionKey:       'decisionTask2C2',
  noteActionKey:     'noteActionTask2C2',
  tagKey:            'calcsTagC2',
  statusKey:         'calcsStatusC2',
  rawNoteKey:        'task2NoteC2',
  filteredNoteKey:   'filteredNote2C2',
  rawNoteKey2:       'task2Note2C2',
  filteredNoteKey2:  'filteredNote2_2C2',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2C2T,
});

makeTaskRoute('/task3T2C2', {
  checkedKey:        'detailsCheckedC2',
  decisionKey:       'decisionTask3C2',
  noteActionKey:     'noteActionTask3C2',
  tagKey:            'sssiTagC2',
  statusKey:         'sssiStatusC2',
  rawNoteKey:        'task3NoteC2',
  filteredNoteKey:   'filteredNote3C2',
  rawNoteKey2:       'task3Note2C2',
  filteredNoteKey2:  'filteredNote3_2C2',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2C2T,
});

makeTaskRoute('/task5T2C2', {
  checkedKey:        'detailsChecked',
  decisionKey:       'decisionTask5C2',
  noteActionKey:     'noteActionTask5C2',
  tagKey:            'paymentTagC2',
  statusKey:         'paymentStatusC2',
  rawNoteKey:        'task5NoteC2',
  filteredNoteKey:   'filteredNote5C2',
  rawNoteKey2:       'task5Note2C2',
  filteredNoteKey2:  'filteredNote5_2C2',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2C2T,
});

makeTaskRoute('/task6T2C2', {
  checkedKey:        'detailsChecked',
  decisionKey:       'decisionTask6C2',
  noteActionKey:     'noteActionTask6C2',
  tagKey:            'budgetTagC2',
  statusKey:         'budgetStatusC2',
  rawNoteKey:        'task6NoteC2',
  filteredNoteKey:   'filteredNote6C2',
  rawNoteKey2:       'task6Note2C2',
  filteredNoteKey2:  'filteredNote6_2C2',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2C2T,
});

// --- Case assignment ---

router.get('/caselistTeam2C2', function (req, res) {
  // Marks case2 as assigned and returns to caselist
  req.session.data.caseAssignedC2 = 'yes';
  res.redirect('/FRPS-D2/caselist');
});

router.get('/setUserFo2C2', function (req, res) {
  // Assigns finance officer role for case2
  req.session.data.financeOfficerC2 = 'yes';
  res.redirect('/FRPS-D2/case2/tasklist-stage');
});

// --- Amendment task routes ---

makeTaskRoute('/task1T2AmC2', {
  decisionKey:       'decisionTaskAm1C2',
  noteActionKey:     'noteActionTaskAm1C2',
  tagKey:            'amend1TagC2',
  statusKey:         'amend1StatusC2',
  rawNoteKey:        'task1AmNoteC2',
  filteredNoteKey:   'filteredNoteAm1C2',
  rawNoteKey2:       'task1_2AmNoteC2',
  filteredNoteKey2:  'filteredNoteAm1_2C2',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2C2T,
});

makeTaskRoute('/task2T2AmC2', {
  decisionKey:       'decisionTaskAm2C2',
  noteActionKey:     'noteActionTaskAm2C2',
  tagKey:            'amend2TagC2',
  statusKey:         'amend2StatusC2',
  rawNoteKey:        'task2AmNoteC2',
  filteredNoteKey:   'filteredNoteAm2C2',
  rawNoteKey2:       'task2_2AmNoteC2',
  filteredNoteKey2:  'filteredNoteAm2_2C2',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2C2T,
});

makeTaskRoute('/task3T2AmC2', {
  decisionKey:       'decisionTaskAm3C2',
  noteActionKey:     'noteActionTaskAm3C2',
  tagKey:            'amend3TagC2',
  statusKey:         'amend3StatusC2',
  rawNoteKey:        'task3AmNoteC2',
  filteredNoteKey:   'filteredNoteAm3C2',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2C2T,
});

// --- Agreement progression ---

router.get('/agreementStage2C2', function (req, res) {
  // Unlocks the agreement tab in the case2 navigation
  req.session.data.agreementStage = 'yes';
  res.redirect('/FRPS-D2/caselist');
});

// --- Agreement task routes ---

makeTaskRoute('/task1AgT2C2', {
  checkedKey:        'AgreeCheckedC2',
  decisionKey:       'decisionAgreeTask1C2',
  noteActionKey:     'noteActionAgreeTask1C2',
  tagKey:            'agreeTagC2',
  statusKey:         'agreeStatusC2',
  rawNoteKey:        'task1ANoteC2',
  filteredNoteKey:   'filteredNote1AC2',
  rawNoteKey2:       'task1ANote2C2',
  filteredNoteKey2:  'filteredNote1A_2C2',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2C2T,
});

makeTaskRoute('/task2AgT2C2', {
  decisionKey:       'decisionAgreeTask2C2',
  noteActionKey:     'noteActionAgreeTask2C2',
  tagKey:            'agreeSTagC2',
  statusKey:         'agreeSStatusC2',
  rawNoteKey:        'task2ANoteC2',
  filteredNoteKey:   'filteredNoteA2C2',
  rawNoteKey2:       'task2ANote2C2',
  filteredNoteKey2:  'filteredNote2A_2C2',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2C2T,
});

// --- Agreement signing ---

router.get('/setAgreeSign2C2', function (req, res) {
  // Records customer signature and advances case2 status
  req.session.data.caseStatusC2 = 'Agreement accepted';
  res.redirect('/tasklistStage2C2');
});

// --- Stage progression ---

router.get('/startC2', function (req, res) {
  // Resets case2 to the start stage (used when re-entering a completed case)
  req.session.data.caseStageC2     = 'start';
  req.session.data.caseStatusC2    = 'Application received';
  req.session.data.caseStatusTagC2 = 'govuk-tag govuk-tag--grey';
  req.session.data.stageCountC2    = 1;
  res.redirect('/FRPS-D2/caselist');
});

makeStageRoute('/tasklistStage2C2', {
  stageCountKey:    'stageCountC2',
  stageKey:         'caseStageC2',
  statusKey:        'caseStatusC2',
  tagKey:           'caseStatusTagC2',
  firstRedirect:    '/FRPS-D2/caselist',
  tasklistRedirect: '/FRPS-D2/case2/tasklist-stage',
});

// Real case (Golden Grange) — same lifecycle pattern as case2 so the first hit
// after clearing data lands on the caselist (with the case row showing 'Application
// received') and subsequent hits walk the case through its stages.
makeStageRoute('/tasklistStageReal', {
  stageCountKey:    'stageCountReal',
  stageKey:         'caseStageReal',
  statusKey:        'caseStatusReal',
  tagKey:           'caseStatusTagReal',
  firstRedirect:    '/FRPS-D2/caselist',
  tasklistRedirect: '/FRPS-D2/caseReal/tasklist-stage',
});

// --- 5-month checks ---

router.get('/5month1C2', function (req, res) {
  // Transitions case2 into the 5-month check phase
  req.session.data.caseStatusC2 = '5 month checks';
  req.session.data.caseStageC2  = '5month';
  res.redirect('/FRPS-D2/case2/tasklist-stage');
});

makeTaskRoute('/task5m1C2', {
  decisionKey:       'decisionTask1mC2',
  noteActionKey:     'noteActionTask1mC2',
  tagKey:            'month5_1TagC2',
  statusKey:         'month5_1StatusC2',
  rawNoteKey:        'task1mNoteC2',
  filteredNoteKey:   'filteredNote1mC2',
  rawNoteKey2:       'task1mNote2C2',
  filteredNoteKey2:  'filteredNote1m_2C2',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2C2T,
});

makeTaskRoute('/task5m2C2', {
  decisionKey:       'decisionTask2mC2',
  noteActionKey:     'noteActionTask2mC2',
  tagKey:            'month5_2TagC2',
  statusKey:         'month5_2StatusC2',
  rawNoteKey:        'task2mNoteC2',
  filteredNoteKey:   'filteredNote2mC2',
  rawNoteKey2:       'task2mNote2C2',
  filteredNoteKey2:  'filteredNote2m_2C2',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2C2T,
});

makeTaskRoute('/task5m3C2', {
  decisionKey:       'decisionTask3mC2',
  noteActionKey:     'noteActionTask3mC2',
  tagKey:            'month5_3TagC2',
  statusKey:         'month5_3StatusC2',
  rawNoteKey:        'task3mNoteC2',
  filteredNoteKey:   'filteredNote3mC2',
  rawNoteKey2:       'task3mNote2C2',
  filteredNoteKey2:  'filteredNote3m_2C2',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2C2T,
});

makeTaskRoute('/task5m4C2', {
  decisionKey:       'decisionTask4mC2',
  noteActionKey:     'noteActionTask4mC2',
  tagKey:            'month5_4TagC2',
  statusKey:         'month5_4StatusC2',
  rawNoteKey:        'task4mNoteC2',
  filteredNoteKey:   'filteredNote4mC2',
  rawNoteKey2:       'task4mNote2C2',
  filteredNoteKey2:  'filteredNote4m_2C2',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2C2T,
});

makeTaskRoute('/task5m5C2', {
  decisionKey:       'decisionTask5mC2',
  noteActionKey:     'noteActionTask5mC2',
  tagKey:            'month5_5TagC2',
  statusKey:         'month5_5StatusC2',
  rawNoteKey:        'task5mNoteC2',
  filteredNoteKey:   'filteredNote5mC2',
  rawNoteKey2:       'task5mNote2C2',
  filteredNoteKey2:  'filteredNote5m_2C2',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2C2T,
});

makeTaskRoute('/task5m6C2', {
  decisionKey:       'decisionTask6mC2',
  noteActionKey:     'noteActionTask6mC2',
  tagKey:            'month5_6TagC2',
  statusKey:         'month5_6StatusC2',
  rawNoteKey:        'task6mNoteC2',
  filteredNoteKey:   'filteredNote6mC2',
  rawNoteKey2:       'task6mNote2C2',
  filteredNoteKey2:  'filteredNote6m_2C2',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2C2T,
});

// --- Utility routes ---

router.get('/caselistResults1', function (req, res) {
  // Marks linked case results as visible and returns to caselist
  req.session.data.linkedCase  = 'yes';
  req.session.data.caseResults = 'yes';
  res.redirect('/FRPS-D2/caselist');
});

router.get('/endTerminateC2', function (req, res) {
  // Ends termination process and restores case2 to 'Agreement accepted' if confirmed
  if (req.session.data.terminateDecision === 'yes') {
    req.session.data.caseStageC2     = 'pay';
    req.session.data.caseStatusC2    = 'Agreement accepted';
    req.session.data.caseStatusTagC2 = 'govuk-tag govuk-tag--green';
  }
  res.redirect('/FRPS-D2/case2/tasklist-stage');
});




// ============================================================
// FRPS-D2/caseReal routes (Golden Grange — auto-generated from case2 block)
// ============================================================

// --- Approval/rejection ---

makeApproveRoute('/app-approve2Real', {
  decisionKey:           'decision1Real',
  approvedKey:           'caseApprovedReal',
  agreementStageKey:     'agreementStageReal',
  reviewNoteKey:         'reviewNoteReal',
  filteredReviewNoteKey: 'filteredReviewNoteReal',
  stageKey:              'caseStageReal',
  statusKey:             'caseStatusReal',
  tagKey:                'caseStatusTagReal',
  onApproveRedirect:     '/tasklistStageReal',
  amendRedirect:         '/FRPS-D2/caseReal/amend-confirm',
  returnRedirect:        '/FRPS-D2/caseReal/return-confirm',
  defaultRedirect:       '/FRPS-D2/caseReal/tasklist-stage',
});

// --- State resets ---

router.get('/resume2Real', function (req, res) {
  // Returns Real case (Golden Grange) to 'In review' after a pause or rejection reopen
  req.session.data.caseStageReal     = 'review';
  req.session.data.caseStatusReal    = 'In review';
  req.session.data.caseStatusTagReal = 'govuk-tag govuk-tag--blue';
  res.redirect('/FRPS-D2/caseReal/tasklist-stage');
});

router.get('/amendReturn1Real', function (req, res) {
  // Cancels amend/return flow and restores Real case (Golden Grange) to 'In review'
  req.session.data.caseStageReal     = 'review';
  req.session.data.caseStatusReal    = 'In review';
  req.session.data.caseStatusTagReal = 'govuk-tag govuk-tag--blue';
  res.redirect('/FRPS-D2/caseReal/tasklist-stage');
});

// --- Confirmation gates ---

router.get('/returnConf1Real', function (req, res) {
  // Proceeds with return if confirmed, otherwise cancels back to tasklist
  if (req.session.data.rConfReal === 'yes') {
    res.redirect('/FRPS-D2/caseReal/tasklist-stage');
  } else {
    res.redirect('/amendReturn1Real');
  }
});

router.get('/terminateConf1Real', function (req, res) {
  // Finalises termination if confirmed, otherwise leaves Real case (Golden Grange) stage unchanged
  if (req.session.data.tConfReal === 'yes') {
    req.session.data.caseStageReal     = 'terminate';
    req.session.data.caseStatusReal    = 'Terminated';
    req.session.data.caseStatusTagReal = 'govuk-tag govuk-tag--red';
  }
  res.redirect('/FRPS-D2/caseReal/tasklist-stage');
});

router.get('/amendConf1Real', function (req, res) {
  // Proceeds with amendment if confirmed, otherwise cancels back to tasklist
  if (req.session.data.aConfReal === 'yes') {
    res.redirect('/FRPS-D2/caseReal/tasklist-stage');
  } else {
    res.redirect('/amendReturn1Real');
  }
});

// --- Amendment flow ---

makeAmendRoute('/amend1Real', {
  decisionKey: 'decisionAmReal',
  stageKey:    'caseStageReal',
  statusKey:   'caseStatusReal',
  tagKey:      'caseStatusTagReal',
  redirectTo:  '/FRPS-D2/caseReal/tasklist-stage',
});

router.get('/amend2Real', function (req, res) {
  // Closes Real case (Golden Grange) via amendment submission
  req.session.data.caseStageReal     = 'amendment_submitted';
  req.session.data.caseStatusReal    = 'Case close by amendment';
  req.session.data.caseStatusTagReal = 'govuk-tag govuk-tag--orange';
  res.redirect('/FRPS-D2/caseReal/tasklist-stage');
});

// --- Agreement sent ---

makeAgreementSentRoute('/aggSent2Real', {
  decisionKey:     'decisionAgReal',
  rawNoteKey:      'agreeNoteReal',
  filteredNoteKey: 'filteredAggNoteReal',
  stageKey:        'caseStageReal',
  statusKey:       'caseStatusReal',
  tagKey:          'caseStatusTagReal',
  onSentRedirect:  '/tasklistStageReal',
  defaultRedirect: '/FRPS-D2/caseReal/tasklist-stage',
});

// --- Termination flow ---

router.get('/terminate1Real', function (req, res) {
  // Begins termination process for Real case (Golden Grange)
  req.session.data.caseStageReal     = 'pending-termination';
  req.session.data.caseStatusReal    = 'Preparing to terminate';
  req.session.data.caseStatusTagReal = 'govuk-tag govuk-tag--orange';
  res.redirect('/FRPS-D2/caseReal/tasklist-stage');
});

router.get('/terminatePrepReal', function (req, res) {
  // Routes termination preparation outcome: confirm page, end process, or default
  const d = req.session.data;
  switch (d.decisionTrReal) {
  case 'Terminate agreement':
    d.filteredTrNoteReal = stripEmptyAndNulls(d.terminateNoteReal);
    return res.redirect('/FRPS-D2/caseReal/terminate-confirm');
  case 'End termination process':
    d.caseStageReal     = 'pay';
    d.caseStatusReal    = 'Agreement accepted';
    d.caseStatusTagReal = 'govuk-tag govuk-tag--green';
    return res.redirect('/FRPS-D2/caseReal/tasklist-stage');
  }
  res.redirect('/FRPS-D2/caseReal/tasklist-stage');
});

// --- Termination task routes ---

const D2RealT = '/FRPS-D2/caseReal/tasklist-stage';

// Note: original task1TrT2Real default branch used wrong keys (terminateTagReal/terminateStatusReal). Fixed to terminate1TagReal/terminate1StatusReal.
makeTaskRoute('/task1TrT2Real', {
  checkedKey:        'terminateCheckedReal',
  decisionKey:       'decisionTerminateTask1Real',
  noteActionKey:     'noteActionTerminateTask1Real',
  tagKey:            'terminate1TagReal',
  statusKey:         'terminate1StatusReal',
  rawNoteKey:        'task1TrNoteReal',
  filteredNoteKey:   'filteredNote1TrReal',
  rawNoteKey2:       'task1TrNote2Real',
  filteredNoteKey2:  'filteredNote1Tr_2Real',
  outcomes:          TERMINATE_OUTCOMES,
  redirectTo:        D2RealT,
});

makeTaskRoute('/task2TrT2Real', {
  decisionKey:       'decisionTerminateTask2Real',
  noteActionKey:     'noteActionTerminateTask2Real',
  tagKey:            'terminate2TagReal',
  statusKey:         'terminate2StatusReal',
  rawNoteKey:        'task2TrNoteReal',
  filteredNoteKey:   'filteredNote2TrReal',
  rawNoteKey2:       'task2TrNote2Real',
  filteredNoteKey2:  'filteredNote2Tr_2Real',
  outcomes:          TERMINATE_OUTCOMES,
  redirectTo:        D2RealT,
});

// --- Task review routes ---

// Note: task5T2Real and task6T2Real use 'detailsChecked' (not detailsCheckedReal) — preserved from original.
makeTaskRoute('/task1T2Real', {
  checkedKey:        'detailsCheckedReal',
  decisionKey:       'decisionTask1Real',
  noteActionKey:     'noteActionTask1Real',
  tagKey:            'detailsTagReal',
  statusKey:         'detailsStatusReal',
  rawNoteKey:        'task1NoteReal',
  filteredNoteKey:   'filteredNote1Real',
  rawNoteKey2:       'task1Note2Real',
  filteredNoteKey2:  'filteredNote1_2Real',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2RealT,
});

makeTaskRoute('/task2T2Real', {
  checkedKey:        'detailsCheckedReal',
  decisionKey:       'decisionTask2Real',
  noteActionKey:     'noteActionTask2Real',
  tagKey:            'calcsTagReal',
  statusKey:         'calcsStatusReal',
  rawNoteKey:        'task2NoteReal',
  filteredNoteKey:   'filteredNote2Real',
  rawNoteKey2:       'task2Note2Real',
  filteredNoteKey2:  'filteredNote2_2Real',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2RealT,
});

makeTaskRoute('/task3T2Real', {
  checkedKey:        'detailsCheckedReal',
  decisionKey:       'decisionTask3Real',
  noteActionKey:     'noteActionTask3Real',
  tagKey:            'sssiTagReal',
  statusKey:         'sssiStatusReal',
  rawNoteKey:        'task3NoteReal',
  filteredNoteKey:   'filteredNote3Real',
  rawNoteKey2:       'task3Note2Real',
  filteredNoteKey2:  'filteredNote3_2Real',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2RealT,
});

makeTaskRoute('/task5T2Real', {
  checkedKey:        'detailsCheckedReal',
  decisionKey:       'decisionTask5Real',
  noteActionKey:     'noteActionTask5Real',
  tagKey:            'paymentTagReal',
  statusKey:         'paymentStatusReal',
  rawNoteKey:        'task5NoteReal',
  filteredNoteKey:   'filteredNote5Real',
  rawNoteKey2:       'task5Note2Real',
  filteredNoteKey2:  'filteredNote5_2Real',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2RealT,
});

makeTaskRoute('/task6T2Real', {
  checkedKey:        'detailsCheckedReal',
  decisionKey:       'decisionTask6Real',
  noteActionKey:     'noteActionTask6Real',
  tagKey:            'budgetTagReal',
  statusKey:         'budgetStatusReal',
  rawNoteKey:        'task6NoteReal',
  filteredNoteKey:   'filteredNote6Real',
  rawNoteKey2:       'task6Note2Real',
  filteredNoteKey2:  'filteredNote6_2Real',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2RealT,
});

// --- Case assignment ---

router.get('/caselistTeam2Real', function (req, res) {
  // Marks Real case (Golden Grange) as assigned and returns to caselist
  req.session.data.caseAssignedReal = 'yes';
  res.redirect('/FRPS-D2/caselist');
});

router.get('/setUserFo2Real', function (req, res) {
  // Assigns finance officer role for Real case (Golden Grange)
  req.session.data.financeOfficerReal = 'yes';
  res.redirect('/FRPS-D2/caseReal/tasklist-stage');
});

// --- Amendment task routes ---

makeTaskRoute('/task1T2AmReal', {
  decisionKey:       'decisionTaskAm1Real',
  noteActionKey:     'noteActionTaskAm1Real',
  tagKey:            'amend1TagReal',
  statusKey:         'amend1StatusReal',
  rawNoteKey:        'task1AmNoteReal',
  filteredNoteKey:   'filteredNoteAm1Real',
  rawNoteKey2:       'task1_2AmNoteReal',
  filteredNoteKey2:  'filteredNoteAm1_2Real',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2RealT,
});

makeTaskRoute('/task2T2AmReal', {
  decisionKey:       'decisionTaskAm2Real',
  noteActionKey:     'noteActionTaskAm2Real',
  tagKey:            'amend2TagReal',
  statusKey:         'amend2StatusReal',
  rawNoteKey:        'task2AmNoteReal',
  filteredNoteKey:   'filteredNoteAm2Real',
  rawNoteKey2:       'task2_2AmNoteReal',
  filteredNoteKey2:  'filteredNoteAm2_2Real',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2RealT,
});

makeTaskRoute('/task3T2AmReal', {
  decisionKey:       'decisionTaskAm3Real',
  noteActionKey:     'noteActionTaskAm3Real',
  tagKey:            'amend3TagReal',
  statusKey:         'amend3StatusReal',
  rawNoteKey:        'task3AmNoteReal',
  filteredNoteKey:   'filteredNoteAm3Real',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2RealT,
});

// --- Agreement progression ---

router.get('/agreementStage2Real', function (req, res) {
  // Unlocks the agreement tab in the Real case (Golden Grange) navigation
  req.session.data.agreementStageReal = 'yes';
  res.redirect('/FRPS-D2/caselist');
});

// --- Agreement task routes ---

makeTaskRoute('/task1AgT2Real', {
  checkedKey:        'AgreeCheckedReal',
  decisionKey:       'decisionAgreeTask1Real',
  noteActionKey:     'noteActionAgreeTask1Real',
  tagKey:            'agreeTagReal',
  statusKey:         'agreeStatusReal',
  rawNoteKey:        'task1ANoteReal',
  filteredNoteKey:   'filteredNote1AReal',
  rawNoteKey2:       'task1ANote2Real',
  filteredNoteKey2:  'filteredNote1A_2Real',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2RealT,
});

makeTaskRoute('/task2AgT2Real', {
  decisionKey:       'decisionAgreeTask2Real',
  noteActionKey:     'noteActionAgreeTask2Real',
  tagKey:            'agreeSTagReal',
  statusKey:         'agreeSStatusReal',
  rawNoteKey:        'task2ANoteReal',
  filteredNoteKey:   'filteredNoteA2Real',
  rawNoteKey2:       'task2ANote2Real',
  filteredNoteKey2:  'filteredNote2A_2Real',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2RealT,
});

// --- Agreement signing ---

router.get('/setAgreeSign2Real', function (req, res) {
  // Records customer signature and advances Real case (Golden Grange) status
  req.session.data.caseStatusReal = 'Agreement accepted';
  res.redirect('/tasklistStageReal');
});

// --- Stage progression ---

router.get('/startReal', function (req, res) {
  // Resets Real case (Golden Grange) to the start stage (used when re-entering a completed case)
  req.session.data.caseStageReal     = 'start';
  req.session.data.caseStatusReal    = 'Application received';
  req.session.data.caseStatusTagReal = 'govuk-tag govuk-tag--grey';
  req.session.data.stageCountReal    = 1;
  res.redirect('/FRPS-D2/caselist');
});


// Real case (Golden Grange) — same lifecycle pattern as Real case (Golden Grange) so the first hit
// after clearing data lands on the caselist (with the case row showing 'Application
// received') and subsequent hits walk the case through its stages.
makeStageRoute('/tasklistStageReal', {
  stageCountKey:    'stageCountReal',
  stageKey:         'caseStageReal',
  statusKey:        'caseStatusReal',
  tagKey:           'caseStatusTagReal',
  firstRedirect:    '/FRPS-D2/caselist',
  tasklistRedirect: '/FRPS-D2/caseReal/tasklist-stage',
});

// --- 5-month checks ---

router.get('/6month1Real', function (req, res) {
  // Transitions Real case (Golden Grange) into the simple single-task 6-month phase
  req.session.data.caseStatusReal = '6 month checks';
  req.session.data.caseStageReal  = '6month';
  res.redirect('/FRPS-D2/caseReal/tasklist-stage');
});

router.get('/6month1FullReal', function (req, res) {
  // Transitions Real case (Golden Grange) into the FULL 6-month phase
  // (5 tasks: AAC re-run, AAC review, management control, Siti Tenure, LPIS)
  // Per draft content for FGP-1109.
  req.session.data.caseStatusReal = '6 month checks (full)';
  req.session.data.caseStageReal  = '6month-full';
  res.redirect('/FRPS-D2/caseReal/tasklist-stage');
});

makeTaskRoute('/task6m1Real', {
  decisionKey:       'decisionTask1mReal',
  noteActionKey:     'noteActionTask1mReal',
  tagKey:            'month5_1TagReal',
  statusKey:         'month5_1StatusReal',
  rawNoteKey:        'task1mNoteReal',
  filteredNoteKey:   'filteredNote1mReal',
  rawNoteKey2:       'task1mNote2Real',
  filteredNoteKey2:  'filteredNote1m_2Real',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2RealT,
});

makeTaskRoute('/task5m2Real', {
  decisionKey:       'decisionTask2mReal',
  noteActionKey:     'noteActionTask2mReal',
  tagKey:            'month5_2TagReal',
  statusKey:         'month5_2StatusReal',
  rawNoteKey:        'task2mNoteReal',
  filteredNoteKey:   'filteredNote2mReal',
  rawNoteKey2:       'task2mNote2Real',
  filteredNoteKey2:  'filteredNote2m_2Real',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2RealT,
});

makeTaskRoute('/task5m3Real', {
  decisionKey:       'decisionTask3mReal',
  noteActionKey:     'noteActionTask3mReal',
  tagKey:            'month5_3TagReal',
  statusKey:         'month5_3StatusReal',
  rawNoteKey:        'task3mNoteReal',
  filteredNoteKey:   'filteredNote3mReal',
  rawNoteKey2:       'task3mNote2Real',
  filteredNoteKey2:  'filteredNote3m_2Real',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2RealT,
});

makeTaskRoute('/task5m4Real', {
  decisionKey:       'decisionTask4mReal',
  noteActionKey:     'noteActionTask4mReal',
  tagKey:            'month5_4TagReal',
  statusKey:         'month5_4StatusReal',
  rawNoteKey:        'task4mNoteReal',
  filteredNoteKey:   'filteredNote4mReal',
  rawNoteKey2:       'task4mNote2Real',
  filteredNoteKey2:  'filteredNote4m_2Real',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2RealT,
});

makeTaskRoute('/task5m5Real', {
  decisionKey:       'decisionTask5mReal',
  noteActionKey:     'noteActionTask5mReal',
  tagKey:            'month5_5TagReal',
  statusKey:         'month5_5StatusReal',
  rawNoteKey:        'task5mNoteReal',
  filteredNoteKey:   'filteredNote5mReal',
  rawNoteKey2:       'task5mNote2Real',
  filteredNoteKey2:  'filteredNote5m_2Real',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2RealT,
});

makeTaskRoute('/task5m6Real', {
  decisionKey:       'decisionTask6mReal',
  noteActionKey:     'noteActionTask6mReal',
  tagKey:            'month5_6TagReal',
  statusKey:         'month5_6StatusReal',
  rawNoteKey:        'task6mNoteReal',
  filteredNoteKey:   'filteredNote6mReal',
  rawNoteKey2:       'task6mNote2Real',
  filteredNoteKey2:  'filteredNote6m_2Real',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2RealT,
});

// --- Utility routes ---


router.get('/endTerminateReal', function (req, res) {
  // Ends termination process and restores Real case (Golden Grange) to 'Agreement accepted' if confirmed
  if (req.session.data.terminateDecision === 'yes') {
    req.session.data.caseStageReal     = 'pay';
    req.session.data.caseStatusReal    = 'Agreement accepted';
    req.session.data.caseStatusTagReal = 'govuk-tag govuk-tag--green';
  }
  res.redirect('/FRPS-D2/caseReal/tasklist-stage');
});

// ============================================================
// Grasslands grant type — blank-canvas clone of the Golden Grange journey
// (own /Grasslands/caseGrass/ folder, nav + context strip). New grant-type
// prototyping starts here; routes mirror caseReal with a Grass scope token.
// ============================================================

router.get('/grasslandsApplication', function (req, res) {
  req.session.data.largeCase = 'grass';
  req.session.data.grassCalcVariant = 'new';
  res.redirect('/tasklistStageGrass');
});

// ----- Grasslands caselist data + routes -----
// Cases live in data/grasslands-cases.js (reloaded per request so edits show
// live). Routes filter (My / team context / Completed) + paginate, then pass a
// `view` object to the template.
const grasslandsCasesPath = path.join(__dirname, 'data', 'grasslands-cases.js')
function loadGrassCases () {
  delete require.cache[require.resolve(grasslandsCasesPath)]
  return require(grasslandsCasesPath).cases
}
const GRASS_COMPLETED = ['Agreement accepted', 'Rejected', 'Withdrawn']

// Resolve + persist the selected context. The "Switch team" selector posts
// ?ctx=A|B|C|all; otherwise the session's last choice is used (default Team A).
function grassCtx (req) {
  const valid = ['A', 'B', 'C', 'all']
  if (valid.indexOf(req.query.ctx) !== -1) req.session.data.grassCtx = req.query.ctx
  const stored = req.session.data.grassCtx
  return valid.indexOf(stored) !== -1 ? stored : 'A'
}
function grassPaginate (rows, page) {
  const pageSize = 20
  const total = rows.length
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  let p = (page && page > 0) ? page : 1
  if (p > totalPages) p = totalPages
  const startIdx = (p - 1) * pageSize
  const endIdx = Math.min(startIdx + pageSize, total)
  return { rows: rows.slice(startIdx, endIdx), page: p, totalPages: totalPages, total: total, startIdx: startIdx, endIdx: endIdx }
}
function grassCtxFilter (cases, ctx) {
  return ctx === 'all' ? cases : cases.filter(function (c) { return c.team === ctx })
}

// ----- Sorting (server-side, applied to the WHOLE filtered set before
// pagination, so clicking a column header re-sorts every case in the tab, not
// just the 20 on the current page). Default: submitted ascending — oldest to
// newest ("by age"). -----
const GRASS_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
function grassDateVal (s) {
  const parts = String(s || '').trim().split(/\s+/)
  if (parts.length !== 3) return 0
  const d = parseInt(parts[0], 10)
  const m = GRASS_MONTHS.indexOf(parts[1])
  const y = parseInt(parts[2], 10)
  if (isNaN(d) || m === -1 || isNaN(y)) return 0
  return new Date(y, m, d).getTime()
}
const GRASS_SORT_KEYS = ['id', 'business', 'sbi', 'submitted', 'value', 'status', 'stage', 'assignee']
function grassSortState (req) {
  let sort = req.query.sort
  if (GRASS_SORT_KEYS.indexOf(sort) === -1) sort = 'submitted' // default: by age
  const dir = req.query.dir === 'desc' ? 'desc' : 'asc'        // default: oldest first
  return { sort: sort, dir: dir }
}
function grassSortRows (rows, state, req) {
  const factor = state.dir === 'desc' ? -1 : 1
  const key = state.sort
  return rows.slice().sort(function (a, b) {
    if (key === 'submitted') {
      return (grassDateVal(a.submitted) - grassDateVal(b.submitted)) * factor
    }
    if (key === 'value') {
      return ((a.valueK || 0) - (b.valueK || 0)) * factor
    }
    if (key === 'stage') {
      // Pipeline order (Application < Agreement < Payments), not alphabetical.
      // Only MVP rows carry `stage`; elsewhere every row ranks equal (no-op).
      return (grassStageRank(a) - grassStageRank(b)) * factor
    }
    let av = key === 'status' ? grassEffStatus(a, req) : a[key]
    let bv = key === 'status' ? grassEffStatus(b, req) : b[key]
    av = String(av || '').toLowerCase()
    bv = String(bv || '').toLowerCase()
    if (av < bv) return -1 * factor
    if (av > bv) return 1 * factor
    return 0
  })
}
// Sort the full filtered set, paginate, and attach the active sort state so the
// template can render header links + aria-sort and keep sort across page links.
function grassBuildView (rows, req) {
  const sortState = grassSortState(req)
  const view = grassPaginate(grassSortRows(rows, sortState, req), parseInt(req.query.page, 10))
  view.sort = sortState.sort
  view.dir = sortState.dir
  return view
}

// Completed cases (Agreement accepted / Rejected / Withdrawn) are shown only on
// the Completed tab — they are excluded from My and the context tab.
function grassActive (cases) {
  return cases.filter(function (c) { return GRASS_COMPLETED.indexOf(c.status) === -1 })
}

// caseworker name -> team id (e.g. "M Walker" -> "A"), from grasslands-teams.js.
function grassTeamByCaseworker () {
  const map = {}
  require(grasslandsTeamsPath).teams.forEach(function (t) {
    t.caseworkers.forEach(function (cw) { map[cw] = t.id })
  })
  return map
}
// Reassignment overrides — picking a caseworker on the assign screen stores
// id -> assignee in the session; applied on load so a reassignment carries
// through every tab without mutating the data file. Assigning a case to a
// person also moves it into that person's team context (every case has a team).
function grassApplyAssign (cases, req) {
  const map = (req.session.data && req.session.data.grassAssign) || {}
  const teamOf = grassTeamByCaseworker()
  return cases.map(function (c) {
    if (!map[c.id]) return c
    const assignee = map[c.id]
    return Object.assign({}, c, { assignee: assignee, team: teamOf[assignee] || c.team })
  })
}
// The caselist Select checkboxes submit selectCaseGrass; normalise to an array
// (one ticked box arrives as a string, several as an array).
function grassSelectedIds (req) {
  const v = req.query.selectCaseGrass
  if (v === undefined || v === null || v === '') return []
  return Array.isArray(v) ? v : [v]
}

// ----- Filters (Assignee / Status / search) -----
// The "Find an application" panel checkbox values map to the data's assignee
// names and status strings. Selections persist in the session so they carry
// across tabs (like the context selector).
const GRASS_ASSIGNEE_BY_VAL = {
  walker: 'M Walker', rsingh: 'R Singh', tokafor: 'T Okafor',
  carter: 'E Carter', jjones: 'J Jones', pshah: 'P Shah',
  ajones: 'A Jones', lowusu: 'L Owusu', kreed: 'K Reed',
  unassigned: 'Not assigned'
}
const GRASS_STATUS_BY_VAL = {
  'application-received': 'Application received', 'in-review': 'In review',
  'on-hold': 'On hold', 'agreement-drafted': 'Agreement drafted',
  'agreement-offered': 'Agreement offered', 'agreement-accepted': 'Agreement accepted',
  rejected: 'Rejected', withdrawn: 'Withdrawn'
}
const GRASS_VAL_BY_ASSIGNEE = {}
Object.keys(GRASS_ASSIGNEE_BY_VAL).forEach(function (v) { GRASS_VAL_BY_ASSIGNEE[GRASS_ASSIGNEE_BY_VAL[v]] = v })
const GRASS_VAL_BY_STATUS = {}
Object.keys(GRASS_STATUS_BY_VAL).forEach(function (v) { GRASS_VAL_BY_STATUS[GRASS_STATUS_BY_VAL[v]] = v })

// Normalise a checkbox field to an array of real values (the kit appends a
// "_unchecked" sentinel; a single tick arrives as a string).
function grassArr (v) {
  if (v === undefined || v === null || v === '') return []
  return (Array.isArray(v) ? v : [v]).filter(function (x) { return x && x !== '_unchecked' })
}
// Effective status for a row — the live case (Golden Grange) renders its status
// from the session, defaulting to "Application received".
function grassEffStatus (c, req) {
  if (c.status === 'live') return req.session.data.caseStageGrass ? req.session.data.caseStatusGrass : 'Application received'
  return c.status
}
// Apply the active Assignee / Status / search filters. An empty facet imposes
// no constraint (every box ticked === all shown).
function grassFilter (rows, req) {
  const d = req.session.data || {}
  const aNames = grassArr(d.filterAssigneeGrass).map(function (v) { return GRASS_ASSIGNEE_BY_VAL[v] }).filter(Boolean)
  const sNames = grassArr(d.filterStatusGrass).map(function (v) { return GRASS_STATUS_BY_VAL[v] }).filter(Boolean)
  const search = (d.searchGrass || '').toString().trim().toLowerCase()
  return rows.filter(function (c) {
    if (aNames.length && aNames.indexOf(c.assignee) === -1) return false
    if (sNames.length && sNames.indexOf(grassEffStatus(c, req)) === -1) return false
    if (search) {
      // Search is SBI-only for now.
      if (String(c.sbi).toLowerCase().indexOf(search) === -1) return false
    }
    return true
  })
}

// Assignee options for the filter, scoped to the context. For a single team:
// that team's caseworkers (+ "Not assigned"). For All teams: `team` is null and
// the filter uses the autocomplete over `all` (every caseworker + "Not assigned").
function grassAssigneeContext (ctx) {
  const teams = require(grasslandsTeamsPath).teams
  const optFor = function (name) { return { v: GRASS_VAL_BY_ASSIGNEE[name] || 'unassigned', n: name } }
  const all = []
  teams.forEach(function (t) { t.caseworkers.forEach(function (n) { all.push(optFor(n)) }) })
  all.push({ v: 'unassigned', n: 'Not assigned' })
  let team = null
  if (ctx !== 'all') {
    const t = teams.find(function (x) { return x.id === ctx })
    team = (t ? t.caseworkers.map(optFor) : [])
    team.push({ v: 'unassigned', n: 'Not assigned' })
  }
  return { team: team, all: all }
}
// Per-facet counts for the current tab/context base (pre-facet), plus the active
// selections + search, handed to the template so the panel reflects reality.
function grassFilterState (baseRows, req) {
  const d = req.session.data || {}
  const assignee = {}; const status = {}
  Object.keys(GRASS_ASSIGNEE_BY_VAL).forEach(function (v) { assignee[v] = 0 })
  Object.keys(GRASS_STATUS_BY_VAL).forEach(function (v) { status[v] = 0 })
  baseRows.forEach(function (c) {
    const av = GRASS_VAL_BY_ASSIGNEE[c.assignee]; if (av) assignee[av]++
    const sv = GRASS_VAL_BY_STATUS[grassEffStatus(c, req)]; if (sv) status[sv]++
  })
  return {
    assignee: grassArr(d.filterAssigneeGrass),
    status: grassArr(d.filterStatusGrass),
    search: (d.searchGrass || '').toString(),
    counts: { assignee: assignee, status: status }
  }
}
// "Clear filters" link — wipe the filter keys and reload the bare path.
function grassClearedFilters (req, res) {
  if (!req.query.clearGrassFilters) return false
  delete req.session.data.filterAssigneeGrass
  delete req.session.data.filterStatusGrass
  delete req.session.data.filterStageGrass
  delete req.session.data.searchGrass
  res.redirect(req.path)
  return true
}

// ----- grants-dashboard-mvp only: Stage facet (derived from status) -----
// "Stage" is a coarse grouping over the case status, shown/sorted/filtered on the
// MVP GTIF caselist only. Kept out of the shared grassFilter/grassFilterState so
// it can never leak into the original grants-dashboard / Grasslands caselists.
const GRASS_STAGE_OPTS = [
  { v: 'application', n: 'Application' },
  { v: 'agreement', n: 'Agreement' },
  { v: 'payments', n: 'Payments' }
]
const GRASS_STAGE_NAMES = { application: 'Application', agreement: 'Agreement', payments: 'Payments' }
const GRASS_STAGE_RANK = { Application: 1, Agreement: 2, Payments: 3 }
// Map a case's (effective) status to its stage name. Rejected / Withdrawn are
// terminal outcomes with no pipeline stage -> '' (rendered as "—").
function grassStageName (c, req) {
  const eff = grassEffStatus(c, req)
  if (eff === 'Agreement accepted') return 'Payments'
  if (eff === 'Agreement drafted' || eff === 'Agreement offered') return 'Agreement'
  if (eff === 'Application received' || eff === 'In review' || eff === 'On hold') return 'Application'
  return ''
}
// Attach the derived `stage` to every row so display, sort and filter all agree.
// Applied to the base set (before filtering) by every caselist route that shows
// the Stage column.
function grassWithStage (rows, req) {
  return rows.map(function (c) { return Object.assign({}, c, { stage: grassStageName(c, req) }) })
}
// Sort rank from the stage already attached to the row (pipeline order; blank last).
function grassStageRank (c) {
  return GRASS_STAGE_RANK[c.stage] || 4
}
// Apply the Stage filter (session filterStageGrass) on top of the shared filters.
function grassStageFilter (rows, req) {
  const sel = grassArr((req.session.data || {}).filterStageGrass)
  if (!sel.length) return rows
  const names = sel.map(function (v) { return GRASS_STAGE_NAMES[v] }).filter(Boolean)
  return rows.filter(function (c) { return names.indexOf(c.stage) !== -1 })
}
// Selected Stage values, for the filter UI + removable tags.
function grassStageState (req) {
  return { stage: grassArr((req.session.data || {}).filterStageGrass) }
}

// The "My cases" tab can be pointed at any caseworker who has cases. The chosen
// person (default M Walker) drives both the tab label ("<name>'s cases") and the
// filter. The autocomplete range is every user that currently owns at least one
// case (grassUsersWithCases).
function grassAllCaseworkers () {
  let names = []
  require(grasslandsTeamsPath).teams.forEach(function (t) { names = names.concat(t.caseworkers) })
  return names
}
function grassMyAssignee (req) {
  const valid = grassAllCaseworkers()
  if (req.query.myAssignee && valid.indexOf(req.query.myAssignee) !== -1) req.session.data.grassMyAssignee = req.query.myAssignee
  const stored = req.session.data && req.session.data.grassMyAssignee
  return valid.indexOf(stored) !== -1 ? stored : 'M Walker'
}
function grassUsersWithCases (req) {
  const owners = {}
  grassApplyAssign(loadGrassCases(), req).forEach(function (c) {
    if (c.assignee && c.assignee !== 'Not assigned') owners[c.assignee] = true
  })
  return Object.keys(owners).sort()
}

// Budgeting information on the Grasslands caselist is a persistent, per-session
// disclosure that is INDEPENDENT of the caselist filters. ?budget=show / =hide
// flips a session flag (showBudgetGrass); once shown it stays shown until hidden,
// surviving every filter, search, sort, page and tab change on its own — and
// filtering, searching or sorting never touches it.
//
// It used to ride in the query string (?budget=yes, re-serialized from req.query
// on every toggle). That coupled it to the filters two ways: applying a filter
// dropped budget=yes (so the panel closed), and — worse — rebuilding the href via
// URLSearchParams(req.query) comma-joined the multi-value filter params
// (filterStatusGrass=_unchecked,on-hold) into one bad token, which then poisoned
// the session filter and reset the list to all cases. A session flag removes the
// coupling entirely. Only sort/dir/page (query-based caselist state) are carried
// on the toggle link; filters/search live in the session and persist on their own,
// so they are deliberately NOT reserialized here.
function grassBudgetToggle (req) {
  const d = req.session.data || (req.session.data = {})
  if (req.query.budget === 'show') d.showBudgetGrass = true
  else if (req.query.budget === 'hide') d.showBudgetGrass = false
  const showBudget = !!d.showBudgetGrass
  const keep = new URLSearchParams()
  ;['sort', 'dir', 'page'].forEach(function (k) {
    const v = req.query[k]
    if (v != null && v !== '') keep.set(k, v)
  })
  keep.set('budget', showBudget ? 'hide' : 'show')
  return {
    showBudget: showBudget,
    budgetToggleHref: req.path + '?' + keep.toString()
  }
}

// My cases — a chosen caseworker's active cases. Tab-scoped controls only
// (Change assignee); the status/search filter lives on the All cases tab.
router.get('/Grasslands/caselist', function (req, res) {
  if (grassClearedFilters(req, res)) return
  const ctx = grassCtx(req)
  const myAssignee = grassMyAssignee(req)
  const base = grassWithStage(grassApplyAssign(loadGrassCases(), req), req)
  const rows = grassActive(base.filter(function (c) { return c.assignee === myAssignee }))
  res.render('Grasslands/caselist', Object.assign({
    ctx: ctx, myAssignee: myAssignee, usersWithCases: grassUsersWithCases(req), view: grassBuildView(rows, req)
  }, grassBudgetToggle(req)))
})

// High-level dashboard above the scheme caselists. Per-scheme budgeting detail
// now lives on the scheme caselist itself, so this page stays portfolio-level.
router.get('/grants-dashboard/dashboard', function (req, res) {
  res.render('grants-dashboard/dashboard')
})

// Open cases — the selected team's ACTIVE cases (completed excluded). Tab-scoped
// control only (Change team); no status/search filter here.
router.get('/Grasslands/caselist-team', function (req, res) {
  if (grassClearedFilters(req, res)) return
  const ctx = grassCtx(req)
  const base = grassWithStage(grassApplyAssign(loadGrassCases(), req), req)
  const rows = grassActive(grassCtxFilter(base, ctx))
  res.render('Grasslands/caselist-team', Object.assign({
    ctx: ctx, myAssignee: grassMyAssignee(req), view: grassBuildView(rows, req)
  }, grassBudgetToggle(req)))
})

// All cases — EVERY case (all teams, all statuses, including closed/unassigned).
// This tab carries the permanent SBI search + the Status filter.
router.get('/Grasslands/caselist-completed', function (req, res) {
  if (grassClearedFilters(req, res)) return
  const ctx = grassCtx(req)
  const base = grassWithStage(grassApplyAssign(loadGrassCases(), req), req)
  const rows = grassStageFilter(grassFilter(base, req), req)
  res.render('Grasslands/caselist-completed', Object.assign({
    ctx: ctx, grassFilters: grassFilterState(base, req), stageFilters: grassStageState(req), myAssignee: grassMyAssignee(req), view: grassBuildView(rows, req)
  }, grassBudgetToggle(req)))
})

// GTIF caselist — a per-scheme (Green Tech Innovation Fund) view over the SAME
// Grasslands case data, but a single "All cases" tab with the SBI search + Status
// filter + sortable table, plus a scheme-specific funds-allocation bar.
router.get('/grants-dashboard/GTIF-caselist', function (req, res) {
  if (grassClearedFilters(req, res)) return
  const base = grassApplyAssign(loadGrassCases(), req)
  const rows = grassFilter(base, req)
  res.render('grants-dashboard/GTIF-caselist', { grassFilters: grassFilterState(base, req), view: grassBuildView(rows, req) })
})

// MVP working copy of the GTIF caselist (views/grants-dashboard-mvp/). Same data
// and helpers as the route above; separate template so it can diverge freely.
router.get('/grants-dashboard-mvp/GTIF-caselist', function (req, res) {
  if (grassClearedFilters(req, res)) return
  const base = grassWithStage(grassApplyAssign(loadGrassCases(), req), req)
  const rows = grassStageFilter(grassFilter(base, req), req)
  res.render('grants-dashboard-mvp/GTIF-caselist', {
    grassFilters: grassFilterState(base, req),
    stageFilters: grassStageState(req),
    view: grassBuildView(rows, req)
  })
})

// ============================================================
// Woodlands grant — a standalone functional area (different grant type).
// A simple caselist (no checkboxes / assign / filters — just an Application-ID
// search + sortable columns) plus an entitlement-calculation flow:
//   caselist -> Calculate entitlement -> Confirm entitlement -> caselist.
// Data + the current £/hectare lookup live in data/woodlands-cases.js (reloaded
// per request so edits show live and the rate can "change over time"). Confirmed
// entitlements are held in the session (id -> FC available area) and applied on
// load, mirroring the Grasslands reassignment pattern.
// ============================================================
const woodlandsCasesPath = path.join(__dirname, 'data', 'woodlands-cases.js')
function wdLoad () {
  delete require.cache[require.resolve(woodlandsCasesPath)]
  return require(woodlandsCasesPath)
}
// Metadata sync: the WMP caseworking area (data/wmp-cases.js) is the MASTER record
// for any case it shares an id with. Where a Woodlands case and a WMP case have the
// same id, overlay the WMP business + SBI so the two areas can never disagree (e.g.
// WMP-6A8-DXE is "Mellor & Sons" in WMP, and that wins over the Woodlands copy).
function wdCases () {
  const wmpById = {}
  loadWmpCases().forEach(function (m) { wmpById[m.id] = m })
  return wdLoad().cases.map(function (c) {
    const m = wmpById[c.id]
    return m ? Object.assign({}, c, { business: m.business, sbi: m.sbi }) : c
  })
}
// PA3 v8 caseworking applications (data/pa3/v8) that are not in the Woodlands
// caselist still open the case admin: build a minimal case from the v8 record.
function wdV8Case (id) {
  const apps = require('./data/pa3/v8/applications.json')
  const orgs = require('./data/pa3/v8/organisations.json')
  const a = apps.find(function (x) { return x.ref === id })
  if (!a) return null
  const o = orgs.find(function (x) { return x.sbi === a.sbi })
  const area = Math.round((Number(a.overten) + Number(a.underten)) * 100) / 100
  return {
    id: a.ref, business: o ? o.name : a.name, sbi: a.sbi, appliedAreaHa: area,
    fcAreaHa: null, stage: 'Application', status: 'In review', tag: 'blue'
  }
}
function wdFindCase (id) {
  return wdCases().find(function (c) { return c.id === id }) || wdV8Case(id)
}

// £ with thousands separators, no decimals.
function wdGbp (n) {
  const v = Math.round(Number(n) || 0)
  return '£' + v.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}
// £ with thousands separators and 2 decimals (e.g. £1,500.00) — used for the
// claim-amount screens where pence are shown.
function wdGbp2 (n) {
  const parts = (Number(n) || 0).toFixed(2).split('.')
  parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return '£' + parts[0] + '.' + parts[1]
}
// Threshold ("banded") claim amount for an eligible woodland area in hectares:
//   - up to and including 50ha:            flat £1,500
//   - over 50ha up to and including 100ha: £1,500 + £30 for each hectare above 50
//   - over 100ha:                          £3,000 + £15 for each hectare above 100
// Continuous across the bands (100ha = £3,000 either way), so fractional
// hectares are priced pro-rata within the band.
function wdClaimAmount (areaHa) {
  const a = Number(areaHa) || 0
  if (a <= 50) return 1500
  if (a <= 100) return 1500 + 30 * (a - 50)
  return 3000 + 15 * (a - 100)
}

// Confirmed FC available area for a case: session override first, then the data
// file's baseline (advanced cases ship with one), else null (no entitlement yet).
function wdEntArea (c, req) {
  const ov = (req.session.data && req.session.data.woodlandsEntitlements) || {}
  if (ov[c.id] !== undefined && ov[c.id] !== null && ov[c.id] !== '') return Number(ov[c.id])
  return (c.fcAreaHa === 0 || c.fcAreaHa) ? c.fcAreaHa : null
}
// Date the entitlement was created: session (set on confirm) first, then the data
// file's baseline, else null.
function wdEntDate (c, req) {
  const ov = (req.session.data && req.session.data.woodlandsEntitlementDates) || {}
  return ov[c.id] || c.entDate || null
}
// Today as "D Mon YYYY" (used when an entitlement is created through the flow).
function wdToday () {
  const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const d = new Date()
  return d.getDate() + ' ' + m[d.getMonth()] + ' ' + d.getFullYear()
}

// Application-ID search term. Query wins; else the session-persisted value (so it
// survives sort / pagination links that don't carry the param).
function wdSearchTerm (req) {
  if (req.query.searchWood !== undefined) return req.query.searchWood
  return (req.session.data && req.session.data.searchWood) || ''
}

const WD_SORT_KEYS = ['id', 'appDate', 'stage', 'status', 'value', 'entitlement']
const WD_STAGE_RANK = { Application: 1, Agreement: 2, Payments: 3 }
function wdSortState (req) {
  let sort = req.query.sort
  if (WD_SORT_KEYS.indexOf(sort) === -1) sort = 'id'
  const dir = req.query.dir === 'desc' ? 'desc' : 'asc'
  return { sort: sort, dir: dir }
}
function wdSortRows (rows, st) {
  const f = st.dir === 'desc' ? -1 : 1
  const k = st.sort
  return rows.slice().sort(function (a, b) {
    if (k === 'appDate') return (grassDateVal(a.appDate) - grassDateVal(b.appDate)) * f
    if (k === 'value') return (a.value - b.value) * f
    if (k === 'entitlement') {
      // Unset entitlements (null) sort to the bottom ascending / top descending.
      const av = a.entitlement === null ? -1 : a.entitlement
      const bv = b.entitlement === null ? -1 : b.entitlement
      return (av - bv) * f
    }
    if (k === 'stage') return ((WD_STAGE_RANK[a.stage] || 4) - (WD_STAGE_RANK[b.stage] || 4)) * f
    const av = String(a[k] || '').toLowerCase()
    const bv = String(b[k] || '').toLowerCase()
    if (av < bv) return -1 * f
    if (av > bv) return 1 * f
    return 0
  })
}

// Build display rows: attach derived £ Value + Entitlement (and flags). Both are
// priced with the threshold bands (wdClaimAmount) so the caselist agrees with the
// calculate / confirm / entitlement screens. Value = the most the award could be
// (threshold of the applied-for area); Entitlement = threshold of the confirmed
// eligible area.
function wdRows (req) {
  return wdCases().map(function (c) {
    const entArea = wdEntArea(c, req)
    const value = wdClaimAmount(c.appliedAreaHa)
    const entitlement = entArea === null ? null : wdClaimAmount(entArea)
    return Object.assign({}, c, {
      value: value,
      valueDisplay: wdGbp(value),
      entArea: entArea,
      entitlement: entitlement,
      entitlementDisplay: entitlement === null ? '' : wdGbp(entitlement),
      hasEntitlement: entitlement !== null
    })
  })
}
function wdView (req) {
  let rows = wdRows(req)
  const term = (wdSearchTerm(req) || '').toString().trim().toLowerCase()
  if (term) rows = rows.filter(function (r) { return r.id.toLowerCase().indexOf(term) !== -1 })
  const st = wdSortState(req)
  rows = wdSortRows(rows, st)
  const view = grassPaginate(rows, parseInt(req.query.page, 10))
  view.sort = st.sort
  view.dir = st.dir
  view.search = wdSearchTerm(req)
  return view
}

// ============================================================
// Water management — caselist (200 cases, no paging, no assignment, three tabs).
// Search on Case ID or SBI. Cases are ranked by score (highest first, earliest
// application wins a tie); Cumulative value is the running total of Grant value down
// that ranking, so it stays fixed to each case when the table is re-sorted or
// searched. Data: data/water-management-cases.js.
// ============================================================
const waterCasesPath = path.join(__dirname, 'data', 'water-management-cases.js')
// Three tabs over the same 200 cases (?tab=):
//   dedupe  (default) - applications on an SBI that has more than one case, grouped by
//                       SBI, no cumulative value; these open as cases (duplicate check)
//   ranking           - ranked by score with Cumulative value, the budget line and the
//                       Progress list button
//   all               - full case list, Grasslands columns (no assignment, so no Select
//                       or Assignee): ID, Business, SBI, Submitted, Value (£K), Stage, Status
// Statuses: Application received, Removed (session, duplicate removed -> score 0),
// Withdrawn (data file, or a caseworker outcome in the session), Progressed (session, via
// the Progress list or a caseworker's Progress application outcome).
// The budgeting panel above the tabs is client-side (see the template).
const WATER_TABS = ['dedupe', 'ranking', 'all']
const WATER_SORT_KEYS = {
  dedupe: ['id', 'sbi', 'score', 'value', 'date', 'status'],
  ranking: ['id', 'sbi', 'score', 'value', 'cumulative', 'date'],
  all: ['id', 'business', 'sbi', 'date', 'value', 'stage', 'status']
}
const WATER_STATUS_TAG = { 'Application received': 'grey', 'Progressed': 'green', 'Withdrawn': 'yellow', 'Removed': 'red' }
const WATER_DEFAULT_BUDGET = 5000000

function waterMaps (req) {
  const d = (req.session && req.session.data) || {}
  return { removed: d.waterRemoved || {}, withdrawn: d.waterWithdrawn || {}, progressed: d.waterProgressed || {} }
}
function waterStatusOf (c, maps) {
  if (maps.removed[c.id]) return 'Removed'
  if (c.status === 'Withdrawn' || maps.withdrawn[c.id]) return 'Withdrawn'
  if (maps.progressed[c.id]) return 'Progressed'
  return 'Application received'
}
// Every case, ranked: live applications (not Removed / Withdrawn) first by score
// (highest first, earliest date breaks a tie), then the ones out of the running.
// Cumulative value only counts live applications. Also the score tiers the budget
// panel needs (a tier is funded only if every case at that score fits).
function waterRanked (req) {
  delete require.cache[require.resolve(waterCasesPath)]
  delete require.cache[require.resolve(waterAnswersPath)]
  const answers = require(waterAnswersPath)
  const maps = waterMaps(req)
  const cases = require(waterCasesPath).cases
  const sbiCount = {}
  cases.forEach(function (c) { sbiCount[c.sbi] = (sbiCount[c.sbi] || 0) + 1 })
  const rows = cases.map(function (c) {
    const status = waterStatusOf(c, maps)
    const live = status !== 'Removed' && status !== 'Withdrawn'
    return Object.assign({}, c, {
      dateVal: grassDateVal(c.date), status: status, tag: WATER_STATUS_TAG[status], live: live,
      removed: status === 'Removed', multi: sbiCount[c.sbi] > 1,
      score: status === 'Removed' ? 0 : c.score,
      valueDisplay: wdGbp(c.value), valueK: (c.value / 1000).toFixed(1),
      stage: status === 'Progressed' ? 'Agreement' : (live ? 'Application' : '—')
    })
  })
  rows.sort(function (a, b) { return ((a.live ? 0 : 1) - (b.live ? 0 : 1)) || (b.score - a.score) || (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1) })
  let running = 0
  const tiers = []
  rows.forEach(function (r, i) {
    r.rank = i + 1
    if (!r.live) { r.cumulative = null; r.cumulativeDisplay = '–'; return }
    running += r.value
    r.cumulative = running
    r.cumulativeDisplay = wdGbp(running)
    const t = tiers[tiers.length - 1]
    if (t && t.score === r.score) { t.count++; t.cumulative = running } else tiers.push({ score: r.score, count: 1, cumulative: running })
  })
  return { rows: rows, tiers: tiers, answers: answers }
}
// What "within the budget" means for a budget: every live application at or above the
// lowest score whose whole tier fits.
function waterWithinBudget (base, budget) {
  let k = 0
  while (k < base.tiers.length && base.tiers[k].cumulative <= budget) k++
  const minScore = k ? base.tiers[k - 1].score : null
  const within = minScore === null ? [] : base.rows.filter(function (r) { return r.live && r.score >= minScore })
  const allocated = k ? base.tiers[k - 1].cumulative : 0
  return {
    budget: budget, minScore: minScore, withinCount: within.length, allocated: allocated, unspent: budget - allocated,
    toProgress: within.filter(function (r) { return r.status === 'Application received' })
  }
}
function waterBudgetParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? WATER_DEFAULT_BUDGET : n
}
function waterView (req) {
  const d = req.session && req.session.data
  if (d) delete d.waterFlash // opening the list means a removal banner has gone
  const tab = WATER_TABS.indexOf(req.query.tab) === -1 ? 'dedupe' : req.query.tab
  const base = waterRanked(req)
  let rows = base.rows.slice()
  if (tab === 'dedupe') rows = rows.filter(function (r) { return r.multi })
  if (tab === 'all') rows.forEach(function (r) { r.business = base.answers.waterBusinessName(r) })
  const search = (req.query.searchWater !== undefined ? req.query.searchWater : '').toString()
  const term = search.trim().toLowerCase()
  if (term) rows = rows.filter(function (r) { return r.id.indexOf(term) !== -1 || r.sbi.indexOf(term) !== -1 })
  // Default orders: ranking = the ranking itself, dedupe = grouped by SBI, all = by ID.
  const keys = WATER_SORT_KEYS[tab]
  const defaultSort = tab === 'ranking' ? 'rank' : (tab === 'dedupe' ? 'sbi' : 'id')
  const sort = keys.indexOf(req.query.sort) === -1 ? defaultSort : req.query.sort
  const dir = req.query.dir === 'desc' ? 'desc' : 'asc'
  if (sort !== 'rank') {
    const f = dir === 'desc' ? -1 : 1
    const val = function (r) {
      if (sort === 'date') return r.dateVal
      if (sort === 'cumulative') return r.cumulative === null ? Infinity : r.cumulative
      if (sort === 'business') return String(r.business).toLowerCase()
      return r[sort]
    }
    rows.sort(function (a, b) {
      const av = val(a); const bv = val(b)
      const c = av < bv ? -1 : av > bv ? 1 : 0
      // within a group (e.g. one SBI) show the best score first
      return c * f || (b.score - a.score) || (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1)
    })
  }
  const flash = d && d.waterListFlash
  if (d) delete d.waterListFlash
  return { tab: tab, rows: rows, total: rows.length, sort: sort, dir: dir, search: search, tiers: base.tiers, defaultBudget: WATER_DEFAULT_BUDGET, flash: flash || null }
}
router.get('/WaterManagement/caselist', function (req, res) {
  res.set('Cache-Control', 'no-store')
  res.render('WaterManagement/caselist', { view: waterView(req) })
})

// Progress list: moves every application currently within the budget (the budget the
// caseworker has set on the page) to Progressed. Confirmation page first.
router.get('/WaterManagement/progress-list', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const plan = waterWithinBudget(waterRanked(req), waterBudgetParam(req.query.budget))
  res.render('WaterManagement/progress-list', { plan: plan, budgetDisplay: wdGbp(plan.budget), allocatedDisplay: wdGbp(plan.allocated), unspentDisplay: wdGbp(plan.unspent) })
})
router.post('/WaterManagement/progress-list', function (req, res) {
  const plan = waterWithinBudget(waterRanked(req), waterBudgetParam(req.body.budget))
  const d = waterSession(req)
  d.waterProgressed = d.waterProgressed || {}
  const now = new Date()
  plan.toProgress.forEach(function (r) {
    d.waterProgressed[r.id] = { ts: now.getTime(), display: waterStamp(now), iso: now.toISOString(), by: WATER_USER, budget: plan.budget }
  })
  d.waterListFlash = { count: plan.toProgress.length, budget: wdGbp(plan.budget), minScore: plan.minScore }
  // Save before redirecting (the kit writes session files after the redirect goes out).
  req.session.save(function () { res.redirect('/WaterManagement/caselist?tab=ranking') })
})

// Application page for a case on the list (one accordion section per application
// question). All the made-up answers and scores come from
// data/water-management-answers.js, which also drives the caselist Score column.
const waterAnswersPath = path.join(__dirname, 'data', 'water-management-answers.js')
// Old standalone application URL: every application is a case now, so open its tab.
router.get('/WaterManagement/application', function (req, res) {
  res.redirect('/WaterManagement/case/application?id=' + encodeURIComponent(req.query.id || ''))
})

// ============================================================
// Water management CASES (every one of the 200 applications).
// A case has Tasks / Application / Timeline / Notes, in the Grasslands order.
//   Tasks: a task list with ONE task, "Check for duplication" (decision: No duplicate ->
//   status Complete, Duplicate -> red Duplicate tag), then an Outcome with three options -
//   Remove application, Withdraw application, Progress application. An outcome does not
//   need the task to be done first (it can be done offline). Picking one reveals its
//   mandatory note on this Tasks screen; Continue opens a confirmation page showing the
//   note, and Confirm records it. An outcome is final: the case reloads as "Case removed / withdrawn /
//   progressed" with a success banner (shown once).
// Kept in the session:
//   data.waterDup[id]       = { decision: 'duplicate' | 'no-duplicate', ts, display, iso, by }
//   data.waterRemoved[id]   = outcome record  -> status Removed (score 0)
//   data.waterWithdrawn[id] = outcome record  -> status Withdrawn
//   data.waterProgressed[id]= outcome record (or a bulk record from Progress list, no note)
//   data.waterNotes[id]     = [ { id, ts, display, iso, reason, note, by, kind } ]  newest first
// outcome record = { ts, display, iso, by, note, noteId }
// ============================================================
const WATER_USER = 'A Jones'
const WATER_OUTCOMES = {
  remove: {
    store: 'waterRemoved', kind: 'removed', menu: 'Remove application', menuHint: 'Takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to remove this application?',
    bullets: ['set its score to 0%', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for removing this application.',
    button: 'Confirm removal', error: 'Enter a note explaining why you are removing this application',
    reason: 'Application removed', title: 'Case removed', done: 'removed',
    after: 'Its score is now 0% and it no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Removed'
  },
  withdraw: {
    store: 'waterWithdrawn', kind: 'withdrawn', menu: 'Withdraw application', menuHint: 'The applicant has withdrawn it. Takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to withdraw this application?',
    bullets: ['mark it as withdrawn', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for withdrawing this application.',
    button: 'Confirm withdrawal', error: 'Enter a note explaining why this application is being withdrawn',
    reason: 'Application withdrawn', title: 'Case withdrawn', done: 'withdrawn',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Withdrawn'
  },
  progress: {
    store: 'waterProgressed', kind: 'progressed', menu: 'Progress application', menuHint: 'Moves it to Progressed, the next stage',
    heading: 'Are you sure you want to progress this application?',
    bullets: ['move it to Progressed', 'move it on to the next stage (Agreement)', 'close the tasks on this case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for progressing this application.',
    button: 'Confirm progress', error: 'Enter a note explaining why you are progressing this application',
    reason: 'Application progressed', title: 'Case progressed', done: 'progressed',
    after: 'It has moved to the next stage. Your note has been saved.',
    summary: 'Progressed'
  }
}
function waterStamp (d) {
  const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  let h = d.getHours()
  const ap = h >= 12 ? 'pm' : 'am'
  h = h % 12 || 12
  return d.getDate() + ' ' + m[d.getMonth()] + ' ' + d.getFullYear() + ' at ' + h + ':' + String(d.getMinutes()).padStart(2, '0') + ap
}
function waterSession (req) {
  const d = req.session.data
  d.waterRemoved = d.waterRemoved || {}
  d.waterWithdrawn = d.waterWithdrawn || {}
  d.waterProgressed = d.waterProgressed || {}
  d.waterDup = d.waterDup || {}
  d.waterNotes = d.waterNotes || {}
  return d
}
// Context for a case page (any of the 200 applications), or null for an unknown ID.
function waterCaseCtx (req, id) {
  delete require.cache[require.resolve(waterCasesPath)]
  delete require.cache[require.resolve(waterAnswersPath)]
  const answers = require(waterAnswersPath)
  const cases = require(waterCasesPath).cases
  const c = cases.find(function (x) { return x.id === id })
  if (!c) return null
  const d = waterSession(req)
  const maps = waterMaps(req)
  const others = cases.filter(function (x) { return x.sbi === c.sbi }).map(function (x) {
    const st = waterStatusOf(x, maps)
    // likely: the same score and grant value as this case (from the data, so it does not
    // change when a case is removed and shows as 0%)
    return { id: x.id, isThis: x.id === id, status: st, tag: WATER_STATUS_TAG[st], likely: x.id !== id && x.score === c.score && x.value === c.value }
  })
  const caseStatus = waterStatusOf(c, maps)
  // The one outcome record this case has, if any (a bulk Progress list record has no note).
  let outcome = null
  if (caseStatus === 'Removed') outcome = Object.assign({ type: 'remove' }, d.waterRemoved[id])
  else if (caseStatus === 'Withdrawn' && d.waterWithdrawn[id]) outcome = Object.assign({ type: 'withdraw' }, d.waterWithdrawn[id])
  else if (caseStatus === 'Progressed') outcome = Object.assign({ type: 'progress' }, d.waterProgressed[id])
  if (outcome && outcome.budget) outcome.budgetDisplay = wdGbp(outcome.budget)
  return {
    c: c, profile: answers.waterProfileFor(c), others: others, caseStatus: caseStatus,
    final: caseStatus !== 'Application received', outcome: outcome,
    seededWithdrawn: caseStatus === 'Withdrawn' && !d.waterWithdrawn[id],
    dup: d.waterDup[id] || null, notes: d.waterNotes[id] || []
  }
}
function waterCaseOr (req, res, id) {
  res.set('Cache-Control', 'no-store')
  const ctx = waterCaseCtx(req, id)
  if (!ctx) res.redirect('/WaterManagement/caselist')
  return ctx
}
function waterGoTasks (res, id, extra) { res.redirect('/WaterManagement/case/tasks?id=' + id + (extra || '')) }

router.get('/WaterManagement/case/tasks', function (req, res) {
  const ctx = waterCaseOr(req, res, req.query.id)
  if (!ctx) return
  waterRenderTasks(req, res, ctx)
})
function waterRenderTasks (req, res, ctx, extra) {
  const d = waterSession(req)
  // The success banner belongs to the redirect straight after an outcome: show it once,
  // then clear the flag (and the page is no-store so Back never replays it).
  ctx.justDone = d.waterFlash === ctx.c.id
  delete d.waterFlash
  ctx.outcomeError = req.query.error === 'outcome'
  ctx.outcomes = WATER_OUTCOMES
  ctx.formType = ''      // the outcome picked when the form is shown again with an error
  ctx.formNotes = {}     // the notes typed so far, by outcome
  ctx.noteError = ''     // the outcome whose note is missing
  Object.assign(ctx, extra || {})
  res.render('WaterManagement/case/tasks', ctx)
}

// ----- the one task: Check for duplication -----
router.get('/WaterManagement/case/task-duplicate', function (req, res) {
  const ctx = waterCaseOr(req, res, req.query.id)
  if (!ctx) return
  if (ctx.final) return waterGoTasks(res, ctx.c.id)
  res.render('WaterManagement/case/task-duplicate', ctx)
})
router.post('/WaterManagement/case/task-duplicate', function (req, res) {
  const ctx = waterCaseOr(req, res, req.body.id)
  if (!ctx) return
  if (ctx.final) return waterGoTasks(res, ctx.c.id)
  const decision = req.body.decision
  if (decision !== 'duplicate' && decision !== 'no-duplicate') {
    ctx.error = 'Select whether this application is a duplicate'
    return res.render('WaterManagement/case/task-duplicate', ctx)
  }
  const d = waterSession(req)
  const now = new Date()
  d.waterDup[ctx.c.id] = { decision: decision, ts: now.getTime(), display: waterStamp(now), iso: now.toISOString(), by: WATER_USER }
  req.session.save(function () { waterGoTasks(res, ctx.c.id) })
})

// ----- the three outcomes -----
// 1. On Tasks the caseworker picks an outcome; each option reveals its note field (the
//    note is mandatory). 2. A confirmation page shows what will happen and the note.
//    3. Confirm records it. The chosen outcome + note wait in data.waterPending[id].
router.post('/WaterManagement/case/outcome-choose', function (req, res) {
  const ctx = waterCaseOr(req, res, req.body.id)
  if (!ctx) return
  if (ctx.final) return waterGoTasks(res, ctx.c.id)
  const notes = { remove: req.body['note-remove'] || '', withdraw: req.body['note-withdraw'] || '', progress: req.body['note-progress'] || '' }
  const type = req.body.type
  if (!WATER_OUTCOMES[type]) return waterRenderTasks(req, res, ctx, { outcomeError: true, formNotes: notes })
  const text = String(notes[type]).trim()
  if (!text) return waterRenderTasks(req, res, ctx, { formType: type, formNotes: notes, noteError: type })
  const d = waterSession(req)
  d.waterPending = d.waterPending || {}
  d.waterPending[ctx.c.id] = { type: type, note: text }
  req.session.save(function () { res.redirect('/WaterManagement/case/outcome?id=' + ctx.c.id) })
})
router.get('/WaterManagement/case/outcome', function (req, res) {
  const ctx = waterCaseOr(req, res, req.query.id)
  if (!ctx) return
  const pending = (waterSession(req).waterPending || {})[ctx.c.id]
  if (ctx.final || !pending) return waterGoTasks(res, ctx.c.id)
  ctx.type = pending.type
  ctx.o = WATER_OUTCOMES[pending.type]
  ctx.note = pending.note
  res.render('WaterManagement/case/outcome', ctx)
})
router.post('/WaterManagement/case/outcome', function (req, res) {
  const ctx = waterCaseOr(req, res, req.body.id)
  if (!ctx) return
  const d = waterSession(req)
  const pending = (d.waterPending || {})[ctx.c.id]
  if (ctx.final || !pending) return waterGoTasks(res, ctx.c.id)
  const o = WATER_OUTCOMES[pending.type]
  const now = new Date()
  const noteId = String(now.getTime())
  const rec = { ts: now.getTime(), display: waterStamp(now), iso: now.toISOString(), by: WATER_USER, note: pending.note, noteId: noteId }
  d[o.store][ctx.c.id] = rec
  d.waterNotes[ctx.c.id] = [{ id: noteId, ts: rec.ts, display: rec.display, iso: rec.iso, reason: o.reason, note: pending.note, by: WATER_USER, kind: o.kind }].concat(d.waterNotes[ctx.c.id] || [])
  delete d.waterPending[ctx.c.id]
  d.waterFlash = ctx.c.id
  // The kit keeps sessions in files and writes them AFTER the redirect headers have
  // gone out, so the next request could arrive before the outcome is stored. Save
  // first, then redirect.
  req.session.save(function () { waterGoTasks(res, ctx.c.id) })
})
router.get('/WaterManagement/case/remove', function (req, res) {
  waterGoTasks(res, encodeURIComponent(req.query.id || ''))
})


// ----- the other tabs -----
router.get('/WaterManagement/case/application', function (req, res) {
  const ctx = waterCaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagement/case/application', Object.assign(ctx, require(waterAnswersPath).waterApplication(ctx.c)))
})
router.get('/WaterManagement/case/timeline', function (req, res) {
  const ctx = waterCaseOr(req, res, req.query.id)
  if (!ctx) return
  const c = ctx.c
  // Application received: the case's date at a made-up working-hours time.
  const h = ((parseInt(c.id, 10) * 2654435761) >>> 0) >>> 9
  const recv = new Date(grassDateVal(c.date))
  recv.setHours(8 + h % 9, (h >>> 4) % 60)
  const titles = { removed: 'Application removed', withdrawn: 'Application withdrawn', progressed: 'Application progressed', note: 'Note added' }
  const events = ctx.notes.map(function (n) {
    return { title: titles[n.kind] || 'Note added', by: n.by, ts: n.ts, display: n.display, iso: n.iso, noteId: n.id }
  })
  // The task decision (the latest one saved).
  if (ctx.dup) events.push({ title: 'Task - Check for duplication - ' + (ctx.dup.decision === 'duplicate' ? 'Duplicate' : 'No duplicate'), by: ctx.dup.by, ts: ctx.dup.ts, display: ctx.dup.display, iso: ctx.dup.iso })
  // Progressed in bulk by Progress list (no note).
  if (ctx.outcome && ctx.outcome.type === 'progress' && !ctx.outcome.noteId) {
    events.push({ title: 'Application progressed', by: ctx.outcome.by, ts: ctx.outcome.ts, display: ctx.outcome.display, iso: ctx.outcome.iso })
  }
  if (ctx.seededWithdrawn) {
    // Withdrawn by the applicant a few days after it was received (made up from the ID).
    const w = new Date(recv.getTime() + (3 + (h >>> 3) % 20) * 86400000)
    w.setHours(9 + (h >>> 7) % 8, (h >>> 11) % 60)
    events.push({ title: 'Application withdrawn', by: 'the applicant', ts: w.getTime(), display: waterStamp(w), iso: w.toISOString() })
  }
  events.push({ title: 'Application received', by: 'the applicant', ts: recv.getTime(), display: waterStamp(recv), iso: recv.toISOString() })
  events.sort(function (a, b) { return b.ts - a.ts })
  ctx.events = events
  res.render('WaterManagement/case/timeline', ctx)
})
router.get('/WaterManagement/case/notes', function (req, res) {
  const ctx = waterCaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagement/case/notes', ctx)
})
router.get('/WaterManagement/case/add-note', function (req, res) {
  const ctx = waterCaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagement/case/add-note', ctx)
})
router.post('/WaterManagement/case/add-note', function (req, res) {
  const ctx = waterCaseOr(req, res, req.body.id)
  if (!ctx) return
  const text = String(req.body.noteText || '').trim()
  if (!text) {
    ctx.error = 'Enter a note'
    return res.render('WaterManagement/case/add-note', ctx)
  }
  const d = waterSession(req)
  const now = new Date()
  d.waterNotes[ctx.c.id] = [{ id: String(now.getTime()), ts: now.getTime(), display: waterStamp(now), iso: now.toISOString(), reason: 'Note added', note: text, by: WATER_USER, kind: 'note' }].concat(d.waterNotes[ctx.c.id] || [])
  req.session.save(function () { res.redirect('/WaterManagement/case/notes?id=' + ctx.c.id) })
})


// ===== Water management V2 (copy of the area above, for reworking ranking and scoring; own routes, views and session keys) =====
// ============================================================
// Water management — caselist (200 cases, no paging, no assignment, three tabs).
// Search on Case ID or SBI. Cases are ranked by score (highest first, earliest
// application wins a tie); Cumulative value is the running total of Grant value down
// that ranking, so it stays fixed to each case when the table is re-sorted or
// searched. Data: data/water-management-cases.js.
// ============================================================
const waterV2CasesPath = path.join(__dirname, 'data', 'water-management-v2-cases.js')
// Three tabs over the same 200 cases (?tab=):
//   dedupe  (default) - applications on an SBI that has more than one case, grouped by
//                       SBI, no cumulative value; these open as cases (duplicate check)
//   ranking           - ranked by score with Cumulative value, the budget line and the
//                       Progress list button
//   all               - full case list, Grasslands columns (no assignment, so no Select
//                       or Assignee): ID, Business, SBI, Submitted, Value (£K), Stage, Status
// Statuses: Application received, Removed (session, not promoted),
// Withdrawn (data file, or a caseworker outcome in the session), Progressed (session, via
// the Progress list or a caseworker's Progress application outcome).
// The budgeting panel above the tabs is client-side (see the template).
const WATERV2_TABS = ['dedupe', 'ranking']
const WATERV2_SORT_KEYS = {
  dedupe: ['id', 'sbi', 'score', 'value', 'date', 'status'],
  ranking: ['id', 'sbi', 'score', 'value', 'cumulative', 'date'],
  all: ['id', 'business', 'sbi', 'date', 'value', 'stage', 'status']
}
const WATERV2_STATUS_TAG = { 'Application received': 'grey', 'Progressed': 'green', 'Withdrawn': 'yellow', 'Removed': 'red', 'Rejected as duplicate': 'red' }
// Ranking order: Application received first (the only ones that count towards the cumulative value
// and can be promoted), then the rest by status, each group by score. Scores are never changed by an outcome.
const WATERV2_STATUS_ORDER = ['Application received', 'Progressed', 'Rejected as duplicate', 'Removed', 'Withdrawn']
// Cap on the total grant value claimable by one SBI across all its applications.
const WATERV2_SBI_CAP = 200000
const WATERV2_DEFAULT_BUDGET = 5000000

function waterV2Maps (req) {
  const d = (req.session && req.session.data) || {}
  return { rejected: d.waterV2Rejected || {}, removed: d.waterV2Removed || {}, withdrawn: d.waterV2Withdrawn || {}, progressed: d.waterV2Progressed || {} }
}
function waterV2StatusOf (c, maps) {
  if (maps.rejected[c.id]) return 'Rejected as duplicate'
  if (maps.removed[c.id]) return 'Removed'
  if (c.status === 'Withdrawn' || maps.withdrawn[c.id]) return 'Withdrawn'
  if (maps.progressed[c.id]) return 'Progressed'
  return 'Application received'
}
// Every case, ranked: live applications (not Removed / Withdrawn) first by score
// (highest first, earliest date breaks a tie), then the ones out of the running.
// Cumulative value only counts live applications. Also the score tiers the budget
// panel needs (a tier is funded only if every case at that score fits).
function waterV2Ranked (req) {
  delete require.cache[require.resolve(waterV2CasesPath)]
  delete require.cache[require.resolve(waterV2AnswersPath)]
  const answers = require(waterV2AnswersPath)
  const maps = waterV2Maps(req)
  const cases = require(waterV2CasesPath).cases
  const sbiCount = {}
  cases.forEach(function (c) { sbiCount[c.sbi] = (sbiCount[c.sbi] || 0) + 1 })
  // A caseworker can enter a capped value for an application (never more than its grant value);
  // ranking, cumulative value and the SBI cap use it, the original value is kept alongside.
  const cappedMap = (req.session && req.session.data && req.session.data.waterV2Capped) || {}
  const effValue = function (c) { return cappedMap[c.id] ? cappedMap[c.id].value : c.value }
  const sbiLive = {}
  cases.forEach(function (c) { if (waterV2StatusOf(c, maps) === 'Application received') sbiLive[c.sbi] = (sbiLive[c.sbi] || 0) + effValue(c) })
  const rows = cases.map(function (c) {
    const status = waterV2StatusOf(c, maps)
    const live = status === 'Application received'
    return Object.assign({}, c, {
      dateVal: grassDateVal(c.date), status: status, tag: WATERV2_STATUS_TAG[status], live: live,
      removed: status === 'Removed' || status === 'Rejected as duplicate', multi: sbiCount[c.sbi] > 1,
      sbiTotal: sbiLive[c.sbi] || 0,
            value: effValue(c), originalValue: c.value, originalDisplay: wdGbp(c.value), capped: effValue(c) !== c.value,
      valueDisplay: wdGbp(effValue(c)), valueK: (effValue(c) / 1000).toFixed(1),
      stage: status === 'Progressed' ? 'Agreement' : (live ? 'Application' : '—')
    })
  })
  rows.sort(function (a, b) { return (WATERV2_STATUS_ORDER.indexOf(a.status) - WATERV2_STATUS_ORDER.indexOf(b.status)) || (b.score - a.score) || (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1) })
  let running = 0
  const tiers = []
  rows.forEach(function (r, i) {
    r.rank = i + 1
    if (!r.live) { r.cumulative = null; r.cumulativeDisplay = '–'; return }
    running += r.value
    r.cumulative = running
    r.cumulativeDisplay = wdGbp(running)
    const t = tiers[tiers.length - 1]
    if (t && t.score === r.score) { t.count++; t.cumulative = running } else tiers.push({ score: r.score, count: 1, cumulative: running })
  })
  return { rows: rows, tiers: tiers, answers: answers }
}
// What "within the budget" means for a budget: every live application at or above the
// lowest score whose whole tier fits.
// Attrition %: the number of cases that fit the budget (whole score groups) is increased by
// the attrition % (25% -> about a quarter more cases), then rounded to the nearest whole
// score group, so the line moves down. Alternatively a pass score can be set directly, which
// gives the same result as the attrition % that reaches it (the implied attrition).
// Never a split group; never fewer cases than the budget fits; never more than 100% extra.
function waterV2WithinBudget (base, budget, attrition, pass) {
  attrition = attrition || 0
  const tiers = base.tiers
  let k0 = 0
  while (k0 < tiers.length && tiers[k0].cumulative <= budget) k0++
  const cc = []
  tiers.reduce(function (n, t, idx) { n += t.count; cc[idx] = n; return n }, 0)
  const baseCount = k0 ? cc[k0 - 1] : 0
  let k = k0
  if (baseCount && pass !== null && pass !== undefined) {
    // cases at or above the pass score
    let idx = -1
    tiers.forEach(function (t, n) { if (t.score >= pass) idx = n })
    k = Math.max(k0, idx + 1)
  } else if (attrition && baseCount) {
    const target = baseCount * (1 + attrition / 100)
    let best = k0
    let bestDiff = Math.abs(baseCount - target)
    for (let t = k0; t < tiers.length; t++) {
      const diff = Math.abs(cc[t] - target)
      if (diff <= bestDiff) { best = t + 1; bestDiff = diff }
      if (cc[t] > target) break
    }
    k = best
  }
  while (k > k0 && baseCount && (cc[k - 1] / baseCount - 1) * 100 > 100) k--
  const impliedAttrition = baseCount && k ? Math.round((cc[k - 1] / baseCount - 1) * 100) : 0
  const minScore = k ? tiers[k - 1].score : null
  const within = minScore === null ? [] : base.rows.filter(function (r) { return r.live && r.score >= minScore })
  const allocated = k ? tiers[k - 1].cumulative : 0
  return {
    floor: floor || 0, budget: budget, attrition: impliedAttrition, baseCount: baseCount, target: Math.round(baseCount * (1 + impliedAttrition / 100)),
    minScore: minScore, withinCount: within.length, allocated: allocated, unspent: budget - allocated,
    toProgress: within.filter(function (r) { return r.status === 'Application received' })
  }
}
function waterV2PassParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? null : n
}
function waterV2AttritionParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? 0 : Math.min(100, n)
}
function waterV2BudgetParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? WATERV2_DEFAULT_BUDGET : n
}
function waterV2View (req) {
  const d = req.session && req.session.data
  if (d) delete d.waterV2Flash // opening the list means a removal banner has gone
  const tab = WATERV2_TABS.indexOf(req.query.tab) === -1 ? 'dedupe' : req.query.tab
  const base = waterV2Ranked(req)
  let rows = base.rows.slice()
  if (tab === 'dedupe') rows = rows.filter(function (r) { return r.multi })
  if (tab === 'all') rows.forEach(function (r) { r.business = base.answers.waterBusinessName(r) })
  const search = (req.query.searchWater !== undefined ? req.query.searchWater : '').toString()
  const term = search.trim().toLowerCase()
  if (term) rows = rows.filter(function (r) { return r.id.indexOf(term) !== -1 || r.sbi.indexOf(term) !== -1 })
  // Default orders: ranking = the ranking itself, dedupe = grouped by SBI, all = by ID.
  const keys = WATERV2_SORT_KEYS[tab]
  const defaultSort = tab === 'ranking' ? 'rank' : (tab === 'dedupe' ? 'sbi' : 'id')
  const sort = keys.indexOf(req.query.sort) === -1 ? defaultSort : req.query.sort
  const dir = req.query.dir === 'desc' ? 'desc' : 'asc'
  if (sort !== 'rank') {
    const f = dir === 'desc' ? -1 : 1
    const val = function (r) {
      if (sort === 'date') return r.dateVal
      if (sort === 'value') return r.originalValue
      if (sort === 'cumulative') return r.cumulative === null ? Infinity : r.cumulative
      if (sort === 'business') return String(r.business).toLowerCase()
      return r[sort]
    }
    rows.sort(function (a, b) {
      const av = val(a); const bv = val(b)
      const c = av < bv ? -1 : av > bv ? 1 : 0
      // within a group (e.g. one SBI) show the best score first
      return c * f || (b.score - a.score) || (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1)
    })
  }
  const flash = d && d.waterV2ListFlash
  if (d) delete d.waterV2ListFlash
  // SBIs whose applications still in play add up to more than the cap. Whether it is an issue depends
  // on the line (only the applications inside it count), so the page works that out as the line moves.
  const capCandidates = []
  const bySbi = {}
  base.rows.forEach(function (r) { if (r.live) (bySbi[r.sbi] = bySbi[r.sbi] || []).push(r) })
  Object.keys(bySbi).forEach(function (sbi) {
    const rs = bySbi[sbi]
    if (rs.reduce(function (t, r) { return t + r.value }, 0) <= WATERV2_SBI_CAP) return
    capCandidates.push({ sbi: sbi, business: base.answers.waterBusinessName(rs[0]), cases: rs.map(function (r) { return { score: r.score, value: r.value } }) })
  })
  // The capped-value inputs show when the search is one SBI on the ranking tab.
  const capEdit = tab === 'ranking' && /^\d{9}$/.test(search.trim()) && rows.some(function (r) { return r.live })
  const capError = d && d.waterV2CapError
  // "Cleaning finished" is recorded once from Clean the list; the success banner shows once on Scoring and ranking.
  const cleaning = (d && d.waterV2CleaningFinished) || null
  const cleanFlash = !!(d && d.waterV2CleanFlash)
  if (d && tab === 'ranking') delete d.waterV2CleanFlash
  if (d) delete d.waterV2CapError
  // The Capped value column only appears once at least one application has a capped value.
  const anyCapped = base.rows.some(function (r) { return r.capped })
  // Readiness summary inputs: scores of applications still awaiting a decision, and SBIs with more than one of them.
  const liveScores = base.rows.filter(function (r) { return r.status === 'Application received' }).map(function (r) { return r.score })
  const multiSbis = []
  Object.keys(bySbi).forEach(function (sbi) { if (bySbi[sbi].length > 1) multiSbis.push(bySbi[sbi].map(function (r) { return r.score })) })
  // SBIs with more than one application, for the "Review a single SBI" autocomplete on Clean the list.
  const sbiOptions = []
  const seenOpt = {}
  base.rows.forEach(function (r) {
    if (!r.multi || seenOpt[r.sbi]) return
    seenOpt[r.sbi] = true
    sbiOptions.push({ sbi: r.sbi, business: base.answers.waterBusinessName(r) })
  })
  sbiOptions.sort(function (x, y) { return x.sbi < y.sbi ? -1 : 1 })
  return { sbiOptions: sbiOptions, cleaning: cleaning, cleanFlash: cleanFlash, liveScores: liveScores, multiSbis: multiSbis, anyCapped: anyCapped, capCandidates: capCandidates, capEdit: capEdit, capError: capError || null, cap: WATERV2_SBI_CAP, capDisplay: wdGbp(WATERV2_SBI_CAP), tab: tab, rows: rows, total: rows.length, sort: sort, dir: dir, search: search, tiers: base.tiers, defaultBudget: WATERV2_DEFAULT_BUDGET, flash: flash || null }
}
// Set a capped value for one application (from the SBI search results). Never more than its
// grant value; entering the grant value again removes the cap. Written to the case notes.
router.post('/WaterManagementV2/cap', function (req, res) {
  const ctx = waterV2CaseOr(req, res, req.body.id)
  if (!ctx) return
  const d = waterV2Session(req)
  const back = '/WaterManagementV2/caselist?tab=ranking&searchWater=' + encodeURIComponent(ctx.c.sbi)
  const raw = String(req.body.capped === undefined ? '' : req.body.capped).replace(/[^0-9]/g, '')
  const n = parseInt(raw, 10)
  if (ctx.final) return res.redirect(back)
  if (raw === '' || isNaN(n) || n > ctx.c.value) {
    d.waterV2CapError = { id: ctx.c.id, message: 'Enter a capped value for ' + ctx.c.id + ' of ' + wdGbp(ctx.c.value) + ' or less' }
    return req.session.save(function () { res.redirect(back) })
  }
  const now = new Date()
  const before = d.waterV2Capped[ctx.c.id] ? d.waterV2Capped[ctx.c.id].value : ctx.c.value
  if (n === ctx.c.value) delete d.waterV2Capped[ctx.c.id]
  else d.waterV2Capped[ctx.c.id] = { value: n, ts: now.getTime(), display: waterV2Stamp(now), iso: now.toISOString(), by: WATERV2_USER }
  if (n !== before) {
    d.waterV2Notes[ctx.c.id] = [{ id: String(now.getTime()), ts: now.getTime(), display: waterV2Stamp(now), iso: now.toISOString(), reason: 'Capped value set',
      note: n === ctx.c.value ? 'Cap removed: the capped value is back to the grant value of ' + wdGbp(n) : 'Capped value set to ' + wdGbp(n) + ' (grant value ' + wdGbp(ctx.c.value) + ')', by: WATERV2_USER, kind: 'capped' }].concat(d.waterV2Notes[ctx.c.id] || [])
  }
  req.session.save(function () { res.redirect(back) })
})
// Clean the list: the caseworker says cleaning is finished. Recorded, then on to Scoring and ranking.
router.post('/WaterManagementV2/cleaning-finished', function (req, res) {
  const d = waterV2Session(req)
  const now = new Date()
  if (!d.waterV2CleaningFinished) d.waterV2CleaningFinished = { ts: now.getTime(), display: waterV2Stamp(now), iso: now.toISOString(), by: WATERV2_USER }
  d.waterV2CleanFlash = true
  req.session.save(function () { res.redirect('/WaterManagementV2/caselist?tab=ranking') })
})
router.get('/WaterManagementV2/caselist', function (req, res) {
  res.set('Cache-Control', 'no-store')
  res.render('WaterManagementV2/caselist', { view: waterV2View(req) })
})

// Progress list: moves every application currently within the budget (the budget the
// caseworker has set on the page) to Progressed. Confirmation page first.
router.get('/WaterManagementV2/progress-list', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const plan = waterV2WithinBudget(waterV2Ranked(req), waterV2BudgetParam(req.query.budget), waterV2AttritionParam(req.query.attrition), waterV2PassParam(req.query.pass))
  res.render('WaterManagementV2/progress-list', { plan: plan, budgetDisplay: wdGbp(plan.budget), allocatedDisplay: wdGbp(plan.allocated), unspentDisplay: wdGbp(Math.abs(plan.unspent)) })
})
router.post('/WaterManagementV2/progress-list', function (req, res) {
  const plan = waterV2WithinBudget(waterV2Ranked(req), waterV2BudgetParam(req.body.budget), waterV2AttritionParam(req.body.attrition), waterV2PassParam(req.body.pass))
  const d = waterV2Session(req)
  d.waterV2Progressed = d.waterV2Progressed || {}
  const now = new Date()
  plan.toProgress.forEach(function (r) {
    d.waterV2Progressed[r.id] = { ts: now.getTime(), display: waterV2Stamp(now), iso: now.toISOString(), by: WATERV2_USER, budget: plan.budget, attrition: plan.attrition }
  })
  d.waterV2ListFlash = { count: plan.toProgress.length, budget: wdGbp(plan.budget), attrition: plan.attrition, minScore: plan.minScore }
  // Save before redirecting (the kit writes session files after the redirect goes out).
  req.session.save(function () { res.redirect('/WaterManagementV2/caselist?tab=ranking') })
})

// Application page for a case on the list (one accordion section per application
// question). All the made-up answers and scores come from
// data/water-management-answers.js, which also drives the caselist Score column.
const waterV2AnswersPath = path.join(__dirname, 'data', 'water-management-v2-answers.js')
// Old standalone application URL: every application is a case now, so open its tab.
router.get('/WaterManagementV2/application', function (req, res) {
  res.redirect('/WaterManagementV2/case/application?id=' + encodeURIComponent(req.query.id || ''))
})

// ============================================================
// Water management CASES (every one of the 200 applications).
// A case has Tasks / Application / Timeline / Notes, in the Grasslands order.
//   Tasks: a task list with ONE task, "Check for duplication" (decision: No duplicate ->
//   status Complete, Duplicate -> red Duplicate tag), then an Outcome with three options -
//   Remove application, Withdraw application, Progress application. An outcome does not
//   need the task to be done first (it can be done offline). Picking one reveals its
//   mandatory note on this Tasks screen; Continue opens a confirmation page showing the
//   note, and Confirm records it. An outcome is final: the case reloads as "Case removed / withdrawn /
//   progressed" with a success banner (shown once).
// Kept in the session:
//   data.waterV2Dup[id]       = { decision: 'duplicate' | 'no-duplicate', ts, display, iso, by }
//   data.waterV2Removed[id]   = outcome record  -> status Removed
//   data.waterV2Withdrawn[id] = outcome record  -> status Withdrawn
//   data.waterV2Progressed[id]= outcome record (or a bulk record from Progress list, no note)
//   data.waterV2Notes[id]     = [ { id, ts, display, iso, reason, note, by, kind } ]  newest first
// outcome record = { ts, display, iso, by, note, noteId }
// ============================================================
const WATERV2_USER = 'A Jones'
const WATERV2_OUTCOMES = {
  duplicate: {
    store: 'waterV2Rejected', kind: 'rejected', menu: 'Reject as duplicate', menuHint: 'Rejects it as a duplicate of another application, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to reject this application as a duplicate?',
    bullets: ['reject it as a duplicate', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for rejecting this application as a duplicate, for example which application it duplicates.',
    button: 'Confirm rejection', error: 'Enter a note explaining why you are rejecting this application as a duplicate',
    reason: 'Application rejected as a duplicate', title: 'Case rejected as a duplicate', done: 'rejected as a duplicate',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Rejected'
  },
  remove: {
    store: 'waterV2Removed', kind: 'removed', menu: 'Remove application', menuHint: 'Takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to remove this application?',
    bullets: ['take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for removing this application.',
    button: 'Confirm removal', error: 'Enter a note explaining why you are removing this application',
    reason: 'Application removed', title: 'Case removed', done: 'removed',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Removed'
  },
  withdraw: {
    store: 'waterV2Withdrawn', kind: 'withdrawn', menu: 'Withdraw application', menuHint: 'The applicant has withdrawn it. Takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to withdraw this application?',
    bullets: ['mark it as withdrawn', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for withdrawing this application.',
    button: 'Confirm withdrawal', error: 'Enter a note explaining why this application is being withdrawn',
    reason: 'Application withdrawn', title: 'Case withdrawn', done: 'withdrawn',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Withdrawn'
  },
  progress: {
    store: 'waterV2Progressed', kind: 'progressed', menu: 'Progress application', menuHint: 'Moves it to Progressed, the next stage',
    heading: 'Are you sure you want to progress this application?',
    bullets: ['move it to Progressed', 'move it on to the next stage (Agreement)', 'close the tasks on this case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for progressing this application.',
    button: 'Confirm progress', error: 'Enter a note explaining why you are progressing this application',
    reason: 'Application progressed', title: 'Case progressed', done: 'progressed',
    after: 'It has moved to the next stage. Your note has been saved.',
    summary: 'Progressed'
  }
}
function waterV2Stamp (d) {
  const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  let h = d.getHours()
  const ap = h >= 12 ? 'pm' : 'am'
  h = h % 12 || 12
  return d.getDate() + ' ' + m[d.getMonth()] + ' ' + d.getFullYear() + ' at ' + h + ':' + String(d.getMinutes()).padStart(2, '0') + ap
}
function waterV2Session (req) {
  const d = req.session.data
  d.waterV2Rejected = d.waterV2Rejected || {}
  d.waterV2Capped = d.waterV2Capped || {}
  d.waterV2Removed = d.waterV2Removed || {}
  d.waterV2Withdrawn = d.waterV2Withdrawn || {}
  d.waterV2Progressed = d.waterV2Progressed || {}
  d.waterV2Notes = d.waterV2Notes || {}
  return d
}
// Context for a case page (any of the 200 applications), or null for an unknown ID.
function waterV2CaseCtx (req, id) {
  delete require.cache[require.resolve(waterV2CasesPath)]
  delete require.cache[require.resolve(waterV2AnswersPath)]
  const answers = require(waterV2AnswersPath)
  const cases = require(waterV2CasesPath).cases
  const c = cases.find(function (x) { return x.id === id })
  if (!c) return null
  const d = waterV2Session(req)
  const maps = waterV2Maps(req)
  const others = cases.filter(function (x) { return x.sbi === c.sbi }).map(function (x) {
    const st = waterV2StatusOf(x, maps)
    // likely: the same score and grant value as this case (from the data, so it does not
    // change when a case is removed and shows as 0%)
    return { id: x.id, isThis: x.id === id, status: st, tag: WATERV2_STATUS_TAG[st] }
  })
  const caseStatus = waterV2StatusOf(c, maps)
  // The one outcome record this case has, if any (a bulk Progress list record has no note).
  let outcome = null
  if (caseStatus === 'Rejected as duplicate') outcome = Object.assign({ type: 'duplicate' }, d.waterV2Rejected[id])
  else if (caseStatus === 'Removed') outcome = Object.assign({ type: 'remove' }, d.waterV2Removed[id])
  else if (caseStatus === 'Withdrawn' && d.waterV2Withdrawn[id]) outcome = Object.assign({ type: 'withdraw' }, d.waterV2Withdrawn[id])
  else if (caseStatus === 'Progressed') outcome = Object.assign({ type: 'progress' }, d.waterV2Progressed[id])
  if (outcome && outcome.budget) outcome.budgetDisplay = wdGbp(outcome.budget)
  return {
    c: c, profile: answers.waterProfileFor(c), others: others, caseStatus: caseStatus,
    final: caseStatus !== 'Application received', outcome: outcome,
    seededWithdrawn: caseStatus === 'Withdrawn' && !d.waterV2Withdrawn[id],
    notes: d.waterV2Notes[id] || []
  }
}
function waterV2CaseOr (req, res, id) {
  res.set('Cache-Control', 'no-store')
  const ctx = waterV2CaseCtx(req, id)
  if (!ctx) res.redirect('/WaterManagementV2/caselist')
  return ctx
}
function waterV2GoTasks (res, id, extra) { res.redirect('/WaterManagementV2/case/tasks?id=' + id + (extra || '')) }

router.get('/WaterManagementV2/case/tasks', function (req, res) {
  const ctx = waterV2CaseOr(req, res, req.query.id)
  if (!ctx) return
  waterV2RenderTasks(req, res, ctx)
})
function waterV2RenderTasks (req, res, ctx, extra) {
  const d = waterV2Session(req)
  // The success banner belongs to the redirect straight after an outcome: show it once,
  // then clear the flag (and the page is no-store so Back never replays it).
  ctx.justDone = d.waterV2Flash === ctx.c.id
  delete d.waterV2Flash
  ctx.outcomeError = req.query.error === 'outcome'
  ctx.outcomes = WATERV2_OUTCOMES
  ctx.formType = ''      // the outcome picked when the form is shown again with an error
  ctx.formNotes = {}     // the notes typed so far, by outcome
  ctx.noteError = ''     // the outcome whose note is missing
  ctx.formDup = ''       // the duplicate application picked so far
  ctx.dupError = false   // Reject as duplicate without picking the duplicate application
  Object.assign(ctx, extra || {})
  res.render('WaterManagementV2/case/tasks', ctx)
}

// ----- the three outcomes -----
// 1. On Tasks the caseworker picks an outcome; each option reveals its note field (the
//    note is mandatory). 2. A confirmation page shows what will happen and the note.
//    3. Confirm records it. The chosen outcome + note wait in data.waterV2Pending[id].
router.post('/WaterManagementV2/case/outcome-choose', function (req, res) {
  const ctx = waterV2CaseOr(req, res, req.body.id)
  if (!ctx) return
  if (ctx.final) return waterV2GoTasks(res, ctx.c.id)
  const notes = { duplicate: req.body['note-duplicate'] || '', remove: req.body['note-remove'] || '', withdraw: req.body['note-withdraw'] || '', progress: req.body['note-progress'] || '' }
  const type = req.body.type
  if (!WATERV2_OUTCOMES[type]) return waterV2RenderTasks(req, res, ctx, { outcomeError: true, formNotes: notes })
  // Reject as duplicate also needs the other application of the SBI it duplicates.
  const dupOf = String(req.body['duplicate-of'] || '')
  if (type === 'duplicate' && !ctx.others.some(function (o) { return !o.isThis && o.id === dupOf })) {
    return waterV2RenderTasks(req, res, ctx, { formType: type, formNotes: notes, formDup: dupOf, dupError: true, noteError: String(notes[type]).trim() ? '' : type })
  }
  const text = String(notes[type]).trim()
  if (!text) return waterV2RenderTasks(req, res, ctx, { formType: type, formNotes: notes, formDup: dupOf, noteError: type })
  const d = waterV2Session(req)
  d.waterV2Pending = d.waterV2Pending || {}
  d.waterV2Pending[ctx.c.id] = { type: type, note: text, dupOf: type === 'duplicate' ? dupOf : '' }
  req.session.save(function () { res.redirect('/WaterManagementV2/case/outcome?id=' + ctx.c.id) })
})
router.get('/WaterManagementV2/case/outcome', function (req, res) {
  const ctx = waterV2CaseOr(req, res, req.query.id)
  if (!ctx) return
  const pending = (waterV2Session(req).waterV2Pending || {})[ctx.c.id]
  if (ctx.final || !pending) return waterV2GoTasks(res, ctx.c.id)
  ctx.type = pending.type
  ctx.o = WATERV2_OUTCOMES[pending.type]
  ctx.note = pending.note
  ctx.dupOf = pending.dupOf || ''
  res.render('WaterManagementV2/case/outcome', ctx)
})
router.post('/WaterManagementV2/case/outcome', function (req, res) {
  const ctx = waterV2CaseOr(req, res, req.body.id)
  if (!ctx) return
  const d = waterV2Session(req)
  const pending = (d.waterV2Pending || {})[ctx.c.id]
  if (ctx.final || !pending) return waterV2GoTasks(res, ctx.c.id)
  const o = WATERV2_OUTCOMES[pending.type]
  const now = new Date()
  const noteId = String(now.getTime())
  const rec = { ts: now.getTime(), display: waterV2Stamp(now), iso: now.toISOString(), by: WATERV2_USER, note: pending.note, noteId: noteId }
  if (pending.dupOf) rec.duplicateOf = pending.dupOf
  d[o.store][ctx.c.id] = rec
  d.waterV2Notes[ctx.c.id] = [{ id: noteId, ts: rec.ts, display: rec.display, iso: rec.iso, reason: o.reason, note: (pending.dupOf ? 'Duplicate of ' + pending.dupOf + '. ' : '') + pending.note, by: WATERV2_USER, kind: o.kind }].concat(d.waterV2Notes[ctx.c.id] || [])
  delete d.waterV2Pending[ctx.c.id]
  d.waterV2Flash = ctx.c.id
  // The kit keeps sessions in files and writes them AFTER the redirect headers have
  // gone out, so the next request could arrive before the outcome is stored. Save
  // first, then redirect.
  req.session.save(function () { waterV2GoTasks(res, ctx.c.id) })
})
router.get('/WaterManagementV2/case/remove', function (req, res) {
  waterV2GoTasks(res, encodeURIComponent(req.query.id || ''))
})


// ----- the other tabs -----
router.get('/WaterManagementV2/case/application', function (req, res) {
  const ctx = waterV2CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementV2/case/application', Object.assign(ctx, require(waterV2AnswersPath).waterApplication(ctx.c)))
})
router.get('/WaterManagementV2/case/timeline', function (req, res) {
  const ctx = waterV2CaseOr(req, res, req.query.id)
  if (!ctx) return
  const c = ctx.c
  // Application received: the case's date at a made-up working-hours time.
  const h = ((parseInt(c.id, 10) * 2654435761) >>> 0) >>> 9
  const recv = new Date(grassDateVal(c.date))
  recv.setHours(8 + h % 9, (h >>> 4) % 60)
  const titles = { capped: 'Capped value set', rejected: 'Application rejected as a duplicate', removed: 'Application removed', withdrawn: 'Application withdrawn', progressed: 'Application progressed', note: 'Note added' }
  const events = ctx.notes.map(function (n) {
    return { title: titles[n.kind] || 'Note added', by: n.by, ts: n.ts, display: n.display, iso: n.iso, noteId: n.id }
  })
  // Progressed in bulk by Progress list (no note).
  if (ctx.outcome && ctx.outcome.type === 'progress' && !ctx.outcome.noteId) {
    events.push({ title: 'Application progressed', by: ctx.outcome.by, ts: ctx.outcome.ts, display: ctx.outcome.display, iso: ctx.outcome.iso })
  }
  if (ctx.seededWithdrawn) {
    // Withdrawn by the applicant a few days after it was received (made up from the ID).
    const w = new Date(recv.getTime() + (3 + (h >>> 3) % 20) * 86400000)
    w.setHours(9 + (h >>> 7) % 8, (h >>> 11) % 60)
    events.push({ title: 'Application withdrawn', by: 'the applicant', ts: w.getTime(), display: waterV2Stamp(w), iso: w.toISOString() })
  }
  events.push({ title: 'Application received', by: 'the applicant', ts: recv.getTime(), display: waterV2Stamp(recv), iso: recv.toISOString() })
  events.sort(function (a, b) { return b.ts - a.ts })
  ctx.events = events
  res.render('WaterManagementV2/case/timeline', ctx)
})
router.get('/WaterManagementV2/case/notes', function (req, res) {
  const ctx = waterV2CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementV2/case/notes', ctx)
})
router.get('/WaterManagementV2/case/add-note', function (req, res) {
  const ctx = waterV2CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementV2/case/add-note', ctx)
})
router.post('/WaterManagementV2/case/add-note', function (req, res) {
  const ctx = waterV2CaseOr(req, res, req.body.id)
  if (!ctx) return
  const text = String(req.body.noteText || '').trim()
  if (!text) {
    ctx.error = 'Enter a note'
    return res.render('WaterManagementV2/case/add-note', ctx)
  }
  const d = waterV2Session(req)
  const now = new Date()
  d.waterV2Notes[ctx.c.id] = [{ id: String(now.getTime()), ts: now.getTime(), display: waterV2Stamp(now), iso: now.toISOString(), reason: 'Note added', note: text, by: WATERV2_USER, kind: 'note' }].concat(d.waterV2Notes[ctx.c.id] || [])
  req.session.save(function () { res.redirect('/WaterManagementV2/case/notes?id=' + ctx.c.id) })
})

// ===== Water management V3 (copy of V2, for cleaning the list; own routes, views and session keys) =====
// ============================================================
// Water management — caselist (200 cases, no paging, no assignment, three tabs).
// Search on Case ID or SBI. Cases are ranked by score (highest first, earliest
// application wins a tie); Cumulative value is the running total of Grant value down
// that ranking, so it stays fixed to each case when the table is re-sorted or
// searched. Data: data/water-management-cases.js.
// ============================================================
const waterV3CasesPath = path.join(__dirname, 'data', 'water-management-v3-cases.js')
// Three tabs over the same 200 cases (?tab=):
//   dedupe  (default) - applications on an SBI that has more than one case, grouped by
//                       SBI, no cumulative value; these open as cases (duplicate check)
//   ranking           - ranked by score with Cumulative value, the budget line and the
//                       Progress list button
//   all               - full case list, Grasslands columns (no assignment, so no Select
//                       or Assignee): ID, Business, SBI, Submitted, Value (£K), Stage, Status
// Statuses: Application received, Removed (session, not promoted),
// Withdrawn (data file, or a caseworker outcome in the session), Progressed (session, via
// the Progress list or a caseworker's Progress application outcome).
// The budgeting panel above the tabs is client-side (see the template).
const WATERV3_TABS = ['dedupe', 'ranking']
const WATERV3_SORT_KEYS = {
  dedupe: ['id', 'sbi', 'score', 'value', 'date', 'status'],
  ranking: ['id', 'sbi', 'score', 'value', 'cumulative', 'date'],
  all: ['id', 'business', 'sbi', 'date', 'value', 'stage', 'status']
}
const WATERV3_STATUS_TAG = { 'Application received': 'grey', 'Customer review': 'on-hold', 'Progressed': 'green', 'Withdrawn': 'yellow', 'Removed': 'red', 'Rejected as duplicate': 'red', 'Rejected': 'red' }
// Ranking order: Application received first (the only ones that count towards the cumulative value
// and can be promoted), then the rest by status, each group by score. Scores are never changed by an outcome.
const WATERV3_STATUS_ORDER = ['Application received', 'Customer review', 'Progressed', 'Rejected as duplicate', 'Rejected', 'Removed', 'Withdrawn']
// Cap on the total grant value claimable by one SBI across all its applications.
const WATERV3_SBI_CAP = 300000
const WATERV3_DEFAULT_BUDGET = 5000000

function waterV3Maps (req) {
  const d = (req.session && req.session.data) || {}
  return { rejected: d.waterV3Rejected || {}, rejectedAny: d.waterV3RejectedAny || {}, removed: d.waterV3Removed || {}, withdrawn: d.waterV3Withdrawn || {}, progressed: d.waterV3Progressed || {}, onHold: d.waterV3OnHold || {} }
}
function waterV3StatusOf (c, maps) {
  if (maps.rejected[c.id]) return 'Rejected as duplicate'
  if (maps.rejectedAny[c.id]) return 'Rejected'
  if (maps.removed[c.id]) return 'Removed'
  if (c.status === 'Withdrawn' || maps.withdrawn[c.id]) return 'Withdrawn'
  if (maps.progressed[c.id]) return 'Progressed'
  if (maps.onHold && maps.onHold[c.id]) return 'Customer review'
  return 'Application received'
}
// Every case, ranked: live applications (not Removed / Withdrawn) first by score
// (highest first, earliest date breaks a tie), then the ones out of the running.
// Cumulative value only counts live applications. Also the score tiers the budget
// panel needs (a tier is funded only if every case at that score fits).
function waterV3Ranked (req) {
  delete require.cache[require.resolve(waterV3CasesPath)]
  delete require.cache[require.resolve(waterV3AnswersPath)]
  const answers = require(waterV3AnswersPath)
  const maps = waterV3Maps(req)
  // A late application (closedOnly) only exists once the application window has closed.
  const windowClosed = !!(req.session && req.session.data && req.session.data.waterV3Window === 'closed')
  const cases = require(waterV3CasesPath).cases.filter(function (c) { return !c.closedOnly || windowClosed })
  const sbiCount = {}
  cases.forEach(function (c) { sbiCount[c.sbi] = (sbiCount[c.sbi] || 0) + 1 })
  // Capping: the applications for one SBI can only add up to the cap (cumulatively, best score
  // first, earliest date breaking a tie). Applications still in play or already progressed take
  // part, so a capped value stays put once the list is progressed. Value is kept; the capped
  // value is what ranking and cumulative value use.
  const capped = {}
  const used = {}
  cases.filter(function (c) { const s = waterV3StatusOf(c, maps); return s === 'Application received' || s === 'Customer review' || s === 'Progressed' })
    .sort(function (a, b) { return (b.score - a.score) || (grassDateVal(a.date) - grassDateVal(b.date)) || (a.id < b.id ? -1 : 1) })
    .forEach(function (c) {
      const room = Math.max(0, WATERV3_SBI_CAP - (used[c.sbi] || 0))
      capped[c.id] = Math.min(c.value, room)
      used[c.sbi] = (used[c.sbi] || 0) + capped[c.id]
    })
  const effValue = function (c) { return capped[c.id] === undefined ? c.value : capped[c.id] }
  const rows = cases.map(function (c) {
    const status = waterV3StatusOf(c, maps)
    const live = status === 'Application received'
    return Object.assign({}, c, {
      dateVal: grassDateVal(c.date), status: status, tag: WATERV3_STATUS_TAG[status], live: live,
      removed: status === 'Removed' || status === 'Rejected as duplicate' || status === 'Rejected', multi: sbiCount[c.sbi] > 1,
      value: effValue(c), originalValue: c.value, originalDisplay: wdGbp(c.value), capped: effValue(c) !== c.value,
      valueDisplay: wdGbp(effValue(c)), valueK: (effValue(c) / 1000).toFixed(1),
      stage: status === 'Progressed' ? 'Agreement' : (live ? 'Application' : '—')
    })
  })
  rows.sort(function (a, b) { return (WATERV3_STATUS_ORDER.indexOf(a.status) - WATERV3_STATUS_ORDER.indexOf(b.status)) || (b.score - a.score) || (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1) })
  let running = 0
  const tiers = []
  rows.forEach(function (r, i) {
    r.rank = i + 1
    if (!r.live) { r.cumulative = null; r.cumulativeDisplay = '–'; return }
    running += r.value
    r.cumulative = running
    r.cumulativeDisplay = wdGbp(running)
    const t = tiers[tiers.length - 1]
    if (t && t.score === r.score) { t.count++; t.cumulative = running } else tiers.push({ score: r.score, count: 1, cumulative: running })
  })
  return { rows: rows, tiers: tiers, answers: answers }
}
// What "within the budget" means for a budget: every live application at or above the
// lowest score whose whole tier fits.
// Attrition %: the number of cases that fit the budget (whole score groups) is increased by
// the attrition % (25% -> about a quarter more cases), then rounded to the nearest whole
// score group, so the line moves down. Alternatively a pass score can be set directly, which
// gives the same result as the attrition % that reaches it (the implied attrition).
// Never a split group; never fewer cases than the budget fits; never more than 100% extra.
function waterV3WithinBudget (base, budget, attrition, pass, floor) {
  attrition = attrition || 0
  const tiers = base.tiers
  let k0 = 0
  while (k0 < tiers.length && tiers[k0].cumulative <= budget) k0++
  const cc = []
  tiers.reduce(function (n, t, idx) { n += t.count; cc[idx] = n; return n }, 0)
  const baseCount = k0 ? cc[k0 - 1] : 0
  let k = k0
  if (baseCount && pass !== null && pass !== undefined) {
    // cases at or above the pass score
    let idx = -1
    tiers.forEach(function (t, n) { if (t.score >= pass) idx = n })
    k = Math.max(k0, idx + 1)
  } else if (attrition && baseCount) {
    const target = baseCount * (1 + attrition / 100)
    let best = k0
    let bestDiff = Math.abs(baseCount - target)
    for (let t = k0; t < tiers.length; t++) {
      const diff = Math.abs(cc[t] - target)
      if (diff <= bestDiff) { best = t + 1; bestDiff = diff }
      if (cc[t] > target) break
    }
    k = best
  }
  while (k > k0 && baseCount && (cc[k - 1] / baseCount - 1) * 100 > 100) k--
  // A minimum score (default 0) always wins: nothing below it is funded, whatever the budget allows.
  if (floor) { let allowed = 0; tiers.forEach(function (t) { if (t.score >= floor) allowed++ }); k = Math.min(k, allowed) }
  const impliedAttrition = baseCount && k ? Math.round((cc[k - 1] / baseCount - 1) * 100) : 0
  const minScore = k ? tiers[k - 1].score : null
  const within = minScore === null ? [] : base.rows.filter(function (r) { return r.live && r.score >= minScore })
  const allocated = k ? tiers[k - 1].cumulative : 0
  return {
    budget: budget, attrition: impliedAttrition, baseCount: baseCount, target: Math.round(baseCount * (1 + impliedAttrition / 100)),
    minScore: minScore, withinCount: within.length, allocated: allocated, unspent: budget - allocated,
    toProgress: within.filter(function (r) { return r.status === 'Application received' })
  }
}
function waterV3PassParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? null : n
}
function waterV3AttritionParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? 0 : Math.min(100, n)
}
function waterV3BudgetParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? WATERV3_DEFAULT_BUDGET : n
}
function waterV3Issues (req, base) {
  const d = req.session && req.session.data
  // Issues for Clean the list: one per SBI with more than one application. Done = every application labelled.
  const labels = (d && d.waterV3Labels) || {}
  const issueMap = {}
  base.rows.forEach(function (r) { if (r.multi) (issueMap[r.sbi] = issueMap[r.sbi] || []).push(r) })
  const issues = Object.keys(issueMap).sort().map(function (sbi) {
    const rs = issueMap[sbi]
    const set = rs.filter(function (r) { return labels[r.id] }).length
    // A case labelled Duplicate keeps the issue open until it has been withdrawn or rejected as a duplicate.
    const dupOpen = rs.filter(function (r) { return String(labels[r.id] || '').indexOf('duplicate:') === 0 && r.status !== 'Withdrawn' && r.status !== 'Rejected as duplicate' }).length
    const nNot = rs.filter(function (r) { return labels[r.id] === 'not-duplicate' }).length
    const nDup = rs.filter(function (r) { return String(labels[r.id] || '').indexOf('duplicate:') === 0 }).length
    const nMaybe = rs.filter(function (r) { return labels[r.id] === 'maybe-duplicate' }).length
    // Complete only when every application is resolved: a rejected / withdrawn case (any label),
    // or labelled Not duplicate. Not set, May be a duplicate and Duplicate with (not yet rejected) keep it open.
    const closed = function (r) { return r.status === 'Withdrawn' || r.status === 'Rejected as duplicate' || r.status === 'Rejected' }
    const unresolved = rs.filter(function (r) { return !closed(r) && labels[r.id] !== 'not-duplicate' }).length
    return { sbi: sbi, business: base.answers.waterBusinessName(rs[0]), who: ((d && d.waterV3Who) || {})[sbi] || '', count: rs.length, nNotSet: rs.length - nNot - nDup - nMaybe, nMaybe: nMaybe, nNotDup: nNot, nDup: nDup, dupOpen: dupOpen, state: !unresolved ? 'done' : ((set || unresolved < rs.length) ? 'started' : 'new') }
  })
  return issues
}
// Window closed scenario: all the cleaning from the window-open state is done (labels set, duplicates
// rejected, issues owned) and only the late application on SBI 613048257 is left open. Switching back to
// Window open takes the seeded work out again so that state starts with three open issues.
const WATERV3_SEED = {
  labels: { '301489': 'not-duplicate', '301236': 'not-duplicate', '301246': 'not-duplicate', '300245': 'duplicate:301489', '301085': 'duplicate:301489',
    '301305': 'not-duplicate', '301483': 'not-duplicate', '300348': 'duplicate:301305', '300819': 'duplicate:301483',
    '300902': 'not-duplicate', '300493': 'not-duplicate' },
  rejected: { '300245': '301489', '301085': '301489', '300348': '301305', '300819': '301483' },
  who: { '244666513': 'M Walker', '824231248': 'R Singh', '613048257': 'A Jones' }
}
function waterV3SeedWindow (req, state) {
  const d = waterV3Session(req)
  if (state === 'closed' && !d.waterV3ClosedSeeded) {
    const now = new Date()
    d.waterV3ClosedSeeded = true
    Object.keys(WATERV3_SEED.labels).forEach(function (id) { if (!d.waterV3Labels[id]) d.waterV3Labels[id] = WATERV3_SEED.labels[id] })
    Object.keys(WATERV3_SEED.rejected).forEach(function (id) {
      if (d.waterV3Rejected[id]) return
      const note = 'Duplicate of ' + WATERV3_SEED.rejected[id] + ' found while cleaning the list.'
      d.waterV3Rejected[id] = { ts: now.getTime(), display: waterV3Stamp(now), iso: now.toISOString(), by: WATERV3_USER, note: note, noteId: 'seed' + id, duplicateOf: WATERV3_SEED.rejected[id] }
      d.waterV3Notes[id] = [{ id: 'seed' + id, ts: now.getTime(), display: waterV3Stamp(now), iso: now.toISOString(), reason: 'Application rejected as a duplicate', note: note, by: WATERV3_USER, kind: 'rejected' }].concat(d.waterV3Notes[id] || [])
    })
    d.waterV3Who = d.waterV3Who || {}
    Object.keys(WATERV3_SEED.who).forEach(function (sbi) { if (!d.waterV3Who[sbi]) d.waterV3Who[sbi] = WATERV3_SEED.who[sbi] })
  } else if (state === 'open' && d.waterV3ClosedSeeded) {
    d.waterV3ClosedSeeded = false
    Object.keys(WATERV3_SEED.labels).forEach(function (id) { delete d.waterV3Labels[id] })
    Object.keys(WATERV3_SEED.rejected).forEach(function (id) { delete d.waterV3Rejected[id]; delete d.waterV3Notes[id] })
    Object.keys(WATERV3_SEED.who).forEach(function (sbi) { delete (d.waterV3Who || {})[sbi] })
  }
}
function waterV3View (req) {
  const d = req.session && req.session.data
  if (d) delete d.waterV3Flash // opening the list means a removal banner has gone
  if (d && (req.query.window === 'open' || req.query.window === 'closed')) {
    d.waterV3Window = req.query.window
    waterV3SeedWindow(req, req.query.window)
  }
  const tab = WATERV3_TABS.indexOf(req.query.tab) === -1 ? 'dedupe' : req.query.tab
  const base = waterV3Ranked(req)
  let rows = base.rows.slice()
  if (tab === 'dedupe') rows = rows.filter(function (r) { return r.multi })
  if (tab === 'all') rows.forEach(function (r) { r.business = base.answers.waterBusinessName(r) })
  const search = (req.query.searchWater !== undefined ? req.query.searchWater : '').toString()
  const term = search.trim().toLowerCase()
  if (term) rows = rows.filter(function (r) { return r.id.indexOf(term) !== -1 || r.sbi.indexOf(term) !== -1 })
  // Default orders: ranking = the ranking itself, dedupe = grouped by SBI, all = by ID.
  const keys = WATERV3_SORT_KEYS[tab]
  const defaultSort = tab === 'ranking' ? 'rank' : (tab === 'dedupe' ? 'sbi' : 'id')
  const sort = keys.indexOf(req.query.sort) === -1 ? defaultSort : req.query.sort
  const dir = req.query.dir === 'desc' ? 'desc' : 'asc'
  if (sort !== 'rank') {
    const f = dir === 'desc' ? -1 : 1
    const val = function (r) {
      if (sort === 'date') return r.dateVal
      if (sort === 'value') return r.originalValue
      if (sort === 'cumulative') return r.cumulative === null ? Infinity : r.cumulative
      if (sort === 'business') return String(r.business).toLowerCase()
      return r[sort]
    }
    rows.sort(function (a, b) {
      const av = val(a); const bv = val(b)
      const c = av < bv ? -1 : av > bv ? 1 : 0
      // within a group (e.g. one SBI) show the best score first
      return c * f || (b.score - a.score) || (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1)
    })
  }
  const flash = d && d.waterV3ListFlash
  if (d) delete d.waterV3ListFlash
  // The state of the application window: 'open' (inputs can change, the list cannot be progressed)
  // or 'closed' (the modelled list can be progressed). Set from the index links, then remembered.
  const windowState = (d && d.waterV3Window) || 'open'
  // SBIs where capping has occurred (the applications add up to more than the cap).
  const bySbi = {}
  base.rows.forEach(function (r) { if (r.live) (bySbi[r.sbi] = bySbi[r.sbi] || []).push(r) })
  const cappedSbis = []
  const capSeen = {}
  base.rows.forEach(function (r) {
    if (!r.capped || capSeen[r.sbi]) return
    capSeen[r.sbi] = true
    const rs = base.rows.filter(function (x) { return x.sbi === r.sbi && (x.live || x.status === 'Progressed' || x.status === 'Customer review') })
    cappedSbis.push({
      sbi: r.sbi, business: base.answers.waterBusinessName(r), count: rs.length,
      cappedCount: rs.filter(function (x) { return x.capped }).length,
      totalDisplay: wdGbp(rs.reduce(function (t, x) { return t + x.originalValue }, 0)),
      cappedTotalDisplay: wdGbp(rs.reduce(function (t, x) { return t + x.value }, 0))
    })
  })
  cappedSbis.sort(function (a, b) { return a.sbi < b.sbi ? -1 : 1 })
  // "Cleaning finished" is recorded once from Clean the list; the success banner shows once on Scoring and ranking.
  const cleaning = (d && d.waterV3CleaningFinished) || null
  const cleanFlash = !!(d && d.waterV3CleanFlash)
  if (d && tab === 'ranking') delete d.waterV3CleanFlash
  // Readiness summary inputs: scores of applications still awaiting a decision, and SBIs with more than one of them.
  const liveScores = base.rows.filter(function (r) { return r.status === 'Application received' }).map(function (r) { return r.score })
  const multiSbis = []
  Object.keys(bySbi).forEach(function (sbi) { if (bySbi[sbi].length > 1) multiSbis.push(bySbi[sbi].map(function (r) { return r.score })) })
  // SBIs with more than one application, for the "Review a single SBI" autocomplete on Clean the list.
  const sbiOptions = []
  const seenOpt = {}
  base.rows.forEach(function (r) {
    if (!r.multi || seenOpt[r.sbi]) return
    seenOpt[r.sbi] = true
    sbiOptions.push({ sbi: r.sbi, business: base.answers.waterBusinessName(r) })
  })
  sbiOptions.sort(function (x, y) { return x.sbi < y.sbi ? -1 : 1 })
  // Every SBI on the list, for the search autocomplete on Model the list.
  const allSbiOptions = []
  const seenAll = {}
  base.rows.forEach(function (r) {
    if (seenAll[r.sbi]) return
    seenAll[r.sbi] = true
    allSbiOptions.push({ sbi: r.sbi, business: base.answers.waterBusinessName(r) })
  })
  allSbiOptions.sort(function (x, y) { return x.sbi < y.sbi ? -1 : 1 })
  const issues = waterV3Issues(req, base)
  const issuesDone = issues.filter(function (j) { return j.state === 'done' }).length
  return { issues: issues, issuesDone: issuesDone, openIssues: issues.length - issuesDone, sbiOptions: sbiOptions, allSbiOptions: allSbiOptions, cleaning: cleaning, cleanFlash: cleanFlash, liveScores: liveScores, multiSbis: multiSbis, cappedSbis: cappedSbis, windowState: windowState, cap: WATERV3_SBI_CAP, capDisplay: wdGbp(WATERV3_SBI_CAP), tab: tab, rows: rows, total: rows.length, sort: sort, dir: dir, search: search, tiers: base.tiers, defaultBudget: WATERV3_DEFAULT_BUDGET, flash: flash || null }
}
// Clean the list: the caseworker says cleaning is finished. Recorded, then on to Scoring and ranking.
router.post('/WaterManagementV3/cleaning-finished', function (req, res) {
  const d = waterV3Session(req)
  const now = new Date()
  if (!d.waterV3CleaningFinished) d.waterV3CleaningFinished = { ts: now.getTime(), display: waterV3Stamp(now), iso: now.toISOString(), by: WATERV3_USER }
  d.waterV3CleanFlash = true
  req.session.save(function () { res.redirect('/WaterManagementV3/caselist?tab=ranking') })
})
// An issue: the applications on one SBI with a Label dropdown each (Not set / Not duplicate / Duplicate).
// Who owns an issue: one of four caseworkers, or blank. Set on the issue page and saved with the labels.
const WATERV3_WHO = ['A Jones', 'M Walker', 'R Singh', 'T Okafor']
// Compare every application on one SBI side by side (opens in a new tab from the issue).
router.get('/WaterManagementV3/compare', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterV3Ranked(req)
  let rows = base.rows.filter(function (r) { return r.sbi === sbi && r.multi }).sort(function (a, b) { return a.id < b.id ? -1 : 1 })
  if (!rows.length) return res.redirect('/WaterManagementV3/caselist?tab=dedupe')
  // Only the ticked applications, when two or more were chosen on the issue page.
  const ids = [].concat(req.query.ids || []).map(String)
  const picked = rows.filter(function (r) { return ids.indexOf(r.id) !== -1 })
  if (picked.length >= 2) rows = picked
  const compare = require('./data/water-compare.js').buildCompare(rows, require(waterV3AnswersPath).waterApplication)
  res.render('WaterManagementV3/compare', { sbi: sbi, business: base.answers.waterBusinessName(rows[0]), compare: compare })
})
router.get('/WaterManagementV3/issue', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterV3Ranked(req)
  const rows = base.rows.filter(function (r) { return r.sbi === sbi && r.multi }).sort(function (a, b) { return a.id < b.id ? -1 : 1 })
  if (!rows.length) return res.redirect('/WaterManagementV3/caselist?tab=dedupe')
  const labels = waterV3Session(req).waterV3Labels
  rows.forEach(function (r) {
    r.label = labels[r.id] || ''
    r.loc = require(waterV3AnswersPath).waterApplication(r).loc
  })
  const dupOpen = rows.filter(function (r) { return ['Withdrawn', 'Rejected as duplicate', 'Rejected'].indexOf(r.status) === -1 && r.label !== 'not-duplicate' }).length
  res.render('WaterManagementV3/issue', { openIssues: waterV3Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, whoNames: WATERV3_WHO, who: (waterV3Session(req).waterV3Who || {})[sbi] || '', sbi: sbi, business: base.answers.waterBusinessName(rows[0]), rows: rows, dupOpen: dupOpen })
})
router.post('/WaterManagementV3/issue', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterV3Session(req)
  const base = waterV3Ranked(req)
  const issueRows = base.rows.filter(function (r) { return r.sbi === sbi && r.multi })
  if (issueRows.length) {
    d.waterV3Who = d.waterV3Who || {}
    const who = String(req.body.who || '')
    if (WATERV3_WHO.indexOf(who) === -1) delete d.waterV3Who[sbi]
    else d.waterV3Who[sbi] = who
  }
  issueRows.forEach(function (r) {
    const v = req.body['label-' + r.id]
    const other = String(v).indexOf('duplicate:') === 0 ? String(v).slice(10) : ''
    const valid = v === 'not-duplicate' || v === 'maybe-duplicate' || (other && other !== r.id && issueRows.some(function (x) { return x.id === other }))
    if (valid) d.waterV3Labels[r.id] = v
    else delete d.waterV3Labels[r.id]
  })
  req.session.save(function () { res.redirect('/WaterManagementV3/caselist?tab=dedupe') })
})
router.get('/WaterManagementV3/caselist', function (req, res) {
  res.set('Cache-Control', 'no-store')
  res.render('WaterManagementV3/caselist', { view: waterV3View(req) })
})

// Progress list: moves every application currently within the budget (the budget the
// caseworker has set on the page) to Progressed. Confirmation page first.
router.get('/WaterManagementV3/progress-list', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const plan = waterV3WithinBudget(waterV3Ranked(req), waterV3BudgetParam(req.query.budget), waterV3AttritionParam(req.query.attrition), waterV3PassParam(req.query.pass), waterV3PassParam(req.query.min) || 0)
  const issues = waterV3View(req).issues
  const open = issues.filter(function (j) { return j.state !== 'done' })
  res.render('WaterManagementV3/progress-list', { openIssues: open.length, totalIssues: issues.length, plan: plan, budgetDisplay: wdGbp(plan.budget), allocatedDisplay: wdGbp(plan.allocated), unspentDisplay: wdGbp(Math.abs(plan.unspent)) })
})
// CSV of the applications the confirmation page is about to progress (same budget, attrition, pass and minimum score).
router.get('/WaterManagementV3/progress-list.csv', function (req, res) {
  const base = waterV3Ranked(req)
  const plan = waterV3WithinBudget(base, waterV3BudgetParam(req.query.budget), waterV3AttritionParam(req.query.attrition), waterV3PassParam(req.query.pass), waterV3PassParam(req.query.min) || 0)
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Rank', 'Case ID', 'SBI', 'Business', 'Score (%)', 'Value (GBP)', 'Capped value (GBP)', 'Cumulative value (GBP)', 'Date', 'Reservoir', 'Water storage tank', 'Distribution main', 'Total item cost (GBP)', 'Items'].join(',')]
  plan.toProgress.forEach(function (r) {
    const it = base.answers.waterApplication(r).items
    lines.push([r.rank, r.id, r.sbi, q(base.answers.waterBusinessName(r)), r.score, r.originalValue, r.capped ? r.value : '', r.cumulative, q(r.date), q(it.reservoir || ''), q(it.tank || ''), q(it.main || ''), it.rawTotal, q((it.lines || []).join(';\n'))].join(','))
  })
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="applications-to-progress.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.post('/WaterManagementV3/progress-list', function (req, res) {
  const plan = waterV3WithinBudget(waterV3Ranked(req), waterV3BudgetParam(req.body.budget), waterV3AttritionParam(req.body.attrition), waterV3PassParam(req.body.pass), waterV3PassParam(req.body.min) || 0)
  const d = waterV3Session(req)
  d.waterV3Progressed = d.waterV3Progressed || {}
  const now = new Date()
  plan.toProgress.forEach(function (r) {
    d.waterV3Progressed[r.id] = { ts: now.getTime(), display: waterV3Stamp(now), iso: now.toISOString(), by: WATERV3_USER, budget: plan.budget, attrition: plan.attrition }
  })
  d.waterV3ListFlash = { count: plan.toProgress.length, budget: wdGbp(plan.budget), attrition: plan.attrition, minScore: plan.minScore }
  // Save before redirecting (the kit writes session files after the redirect goes out).
  req.session.save(function () { res.redirect('/WaterManagementV3/caselist?tab=ranking') })
})

// Application page for a case on the list (one accordion section per application
// question). All the made-up answers and scores come from
// data/water-management-answers.js, which also drives the caselist Score column.
const waterV3AnswersPath = path.join(__dirname, 'data', 'water-management-v3-answers.js')
// Old standalone application URL: every application is a case now, so open its tab.
router.get('/WaterManagementV3/application', function (req, res) {
  res.redirect('/WaterManagementV3/case/application?id=' + encodeURIComponent(req.query.id || ''))
})

// ============================================================
// Water management CASES (every one of the 200 applications).
// A case has Tasks / Application / Timeline / Notes, in the Grasslands order.
//   Tasks: a task list with ONE task, "Check for duplication" (decision: No duplicate ->
//   status Complete, Duplicate -> red Duplicate tag), then an Outcome with three options -
//   Remove application, Withdraw application, Progress application. An outcome does not
//   need the task to be done first (it can be done offline). Picking one reveals its
//   mandatory note on this Tasks screen; Continue opens a confirmation page showing the
//   note, and Confirm records it. An outcome is final: the case reloads as "Case removed / withdrawn /
//   progressed" with a success banner (shown once).
// Kept in the session:
//   data.waterV3Dup[id]       = { decision: 'duplicate' | 'no-duplicate', ts, display, iso, by }
//   data.waterV3Removed[id]   = outcome record  -> status Removed
//   data.waterV3Withdrawn[id] = outcome record  -> status Withdrawn
//   data.waterV3Progressed[id]= outcome record (or a bulk record from Progress list, no note)
//   data.waterV3Notes[id]     = [ { id, ts, display, iso, reason, note, by, kind } ]  newest first
// outcome record = { ts, display, iso, by, note, noteId }
// ============================================================
const WATERV3_USER = 'A Jones'
const WATERV3_OUTCOMES = {
  duplicate: {
    store: 'waterV3Rejected', kind: 'rejected', menu: 'Reject as duplicate', menuHint: 'Rejects it as a duplicate of another application, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to reject this application as a duplicate?',
    bullets: ['reject it as a duplicate', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for rejecting this application as a duplicate, for example which application it duplicates.',
    button: 'Confirm rejection', error: 'Enter a note explaining why you are rejecting this application as a duplicate',
    reason: 'Application rejected as a duplicate', title: 'Case rejected as a duplicate', done: 'rejected as a duplicate',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Rejected'
  },
  reject: {
    store: 'waterV3RejectedAny', kind: 'rejected-case', menu: 'Reject', menuHint: 'Rejects the application, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to reject this application?',
    bullets: ['reject the application', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for rejecting this application.',
    button: 'Confirm rejection', error: 'Enter a note explaining why you are rejecting this application',
    reason: 'Application rejected', title: 'Case rejected', done: 'rejected',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Rejected'
  },
  remove: {
    store: 'waterV3Removed', kind: 'removed', menu: 'Remove application', menuHint: 'Takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to remove this application?',
    bullets: ['take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for removing this application.',
    button: 'Confirm removal', error: 'Enter a note explaining why you are removing this application',
    reason: 'Application removed', title: 'Case removed', done: 'removed',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Removed'
  },
  withdraw: {
    store: 'waterV3Withdrawn', kind: 'withdrawn', menu: 'Withdraw application', menuHint: 'The applicant has withdrawn it. Takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to withdraw this application?',
    bullets: ['mark it as withdrawn', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for withdrawing this application.',
    button: 'Confirm withdrawal', error: 'Enter a note explaining why this application is being withdrawn',
    reason: 'Application withdrawn', title: 'Case withdrawn', done: 'withdrawn',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Withdrawn'
  },
  hold: {
    store: 'waterV3OnHold', kind: 'on-hold', menu: 'On hold for customer review', menuHint: 'Pauses the case while the applicant reviews it. Takes it out of scoring and ranking until you make a decision',
    heading: 'Are you sure you want to put this application on hold for customer review?',
    bullets: ['set the status to Customer review', 'take it out of scoring and ranking while it is on hold'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for putting this application on hold, for example what the customer needs to review.',
    button: 'Confirm on hold', error: 'Enter a note explaining why you are putting this application on hold',
    reason: 'Application put on hold for customer review', title: 'Case on hold for customer review', done: 'put on hold for customer review',
    after: 'It is paused and no longer counts in scoring and ranking until you make a decision. Your note has been saved.',
    summary: 'Put on hold'
  },
  progress: {
    store: 'waterV3Progressed', kind: 'progressed', menu: 'Progress application', menuHint: 'Moves it to Progressed, the next stage',
    heading: 'Are you sure you want to progress this application?',
    bullets: ['move it to Progressed', 'move it on to the next stage (Agreement)', 'close the tasks on this case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for progressing this application.',
    button: 'Confirm progress', error: 'Enter a note explaining why you are progressing this application',
    reason: 'Application progressed', title: 'Case progressed', done: 'progressed',
    after: 'It has moved to the next stage. Your note has been saved.',
    summary: 'Progressed'
  }
}
function waterV3Stamp (d) {
  const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  let h = d.getHours()
  const ap = h >= 12 ? 'pm' : 'am'
  h = h % 12 || 12
  return d.getDate() + ' ' + m[d.getMonth()] + ' ' + d.getFullYear() + ' at ' + h + ':' + String(d.getMinutes()).padStart(2, '0') + ap
}
function waterV3Session (req) {
  const d = req.session.data
  d.waterV3Rejected = d.waterV3Rejected || {}
  d.waterV3Capped = d.waterV3Capped || {}
  d.waterV3Labels = d.waterV3Labels || {}
  d.waterV3Removed = d.waterV3Removed || {}
  d.waterV3RejectedAny = d.waterV3RejectedAny || {}
  d.waterV3Withdrawn = d.waterV3Withdrawn || {}
  d.waterV3Progressed = d.waterV3Progressed || {}
  d.waterV3OnHold = d.waterV3OnHold || {}
  d.waterV3Notes = d.waterV3Notes || {}
  return d
}
// Context for a case page (any of the 200 applications), or null for an unknown ID.
function waterV3CaseCtx (req, id) {
  delete require.cache[require.resolve(waterV3CasesPath)]
  delete require.cache[require.resolve(waterV3AnswersPath)]
  const answers = require(waterV3AnswersPath)
  const cases = require(waterV3CasesPath).cases
  const c = cases.find(function (x) { return x.id === id })
  if (!c) return null
  const d = waterV3Session(req)
  const maps = waterV3Maps(req)
  const others = cases.filter(function (x) { return x.sbi === c.sbi }).map(function (x) {
    const st = waterV3StatusOf(x, maps)
    // likely: the same score and grant value as this case (from the data, so it does not
    // change when a case is removed and shows as 0%)
    return { id: x.id, isThis: x.id === id, status: st, tag: WATERV3_STATUS_TAG[st] }
  })
  const caseStatus = waterV3StatusOf(c, maps)
  // The one outcome record this case has, if any (a bulk Progress list record has no note).
  let outcome = null
  if (caseStatus === 'Rejected as duplicate') outcome = Object.assign({ type: 'duplicate' }, d.waterV3Rejected[id])
  else if (caseStatus === 'Rejected') outcome = Object.assign({ type: 'reject' }, d.waterV3RejectedAny[id])
  else if (caseStatus === 'Removed') outcome = Object.assign({ type: 'remove' }, d.waterV3Removed[id])
  else if (caseStatus === 'Withdrawn' && d.waterV3Withdrawn[id]) outcome = Object.assign({ type: 'withdraw' }, d.waterV3Withdrawn[id])
  else if (caseStatus === 'Progressed') outcome = Object.assign({ type: 'progress' }, d.waterV3Progressed[id])
  else if (caseStatus === 'Customer review') outcome = Object.assign({ type: 'hold' }, d.waterV3OnHold[id])
  if (outcome && outcome.budget) outcome.budgetDisplay = wdGbp(outcome.budget)
  return {
    labelDup: String(d.waterV3Labels[id] || '').indexOf('duplicate:') === 0 ? String(d.waterV3Labels[id]).slice(10) : '',
    c: c, profile: answers.waterProfileFor(c), others: others, caseStatus: caseStatus,
    final: caseStatus !== 'Application received' && caseStatus !== 'Customer review', onHold: caseStatus === 'Customer review', outcome: outcome,
    seededWithdrawn: caseStatus === 'Withdrawn' && !d.waterV3Withdrawn[id],
    notes: d.waterV3Notes[id] || []
  }
}
function waterV3CaseOr (req, res, id) {
  res.set('Cache-Control', 'no-store')
  const ctx = waterV3CaseCtx(req, id)
  if (!ctx) res.redirect('/WaterManagementV3/caselist')
  return ctx
}
function waterV3GoTasks (res, id, extra) { res.redirect('/WaterManagementV3/case/tasks?id=' + id + (extra || '')) }

router.get('/WaterManagementV3/case/tasks', function (req, res) {
  const ctx = waterV3CaseOr(req, res, req.query.id)
  if (!ctx) return
  waterV3RenderTasks(req, res, ctx)
})
function waterV3RenderTasks (req, res, ctx, extra) {
  const d = waterV3Session(req)
  // The success banner belongs to the redirect straight after an outcome: show it once,
  // then clear the flag (and the page is no-store so Back never replays it).
  ctx.justDone = d.waterV3Flash === ctx.c.id
  delete d.waterV3Flash
  ctx.outcomeError = req.query.error === 'outcome'
  ctx.outcomes = WATERV3_OUTCOMES
  ctx.formType = ''      // the outcome picked when the form is shown again with an error
  ctx.formNotes = {}     // the notes typed so far, by outcome
  ctx.noteError = ''     // the outcome whose note is missing
  ctx.formDup = ''       // the duplicate application picked so far
  ctx.dupError = false   // Reject as duplicate without picking the duplicate application
  Object.assign(ctx, extra || {})
  res.render('WaterManagementV3/case/tasks', ctx)
}

// ----- the three outcomes -----
// 1. On Tasks the caseworker picks an outcome; each option reveals its note field (the
//    note is mandatory). 2. A confirmation page shows what will happen and the note.
//    3. Confirm records it. The chosen outcome + note wait in data.waterV3Pending[id].
router.post('/WaterManagementV3/case/outcome-choose', function (req, res) {
  const ctx = waterV3CaseOr(req, res, req.body.id)
  if (!ctx) return
  if (ctx.final) return waterV3GoTasks(res, ctx.c.id)
  const notes = { duplicate: req.body['note-duplicate'] || '', reject: req.body['note-reject'] || '', remove: req.body['note-remove'] || '', withdraw: req.body['note-withdraw'] || '', hold: req.body['note-hold'] || '', progress: req.body['note-progress'] || '' }
  const type = req.body.type
  if (!WATERV3_OUTCOMES[type]) return waterV3RenderTasks(req, res, ctx, { outcomeError: true, formNotes: notes })
  // Reject as duplicate is only offered when the case is labelled "Duplicate with <case ID>"; that label gives the duplicate.
  const dupOf = ctx.labelDup
  if (type === 'duplicate' && !dupOf) return waterV3RenderTasks(req, res, ctx, { outcomeError: true, formNotes: notes })
  const text = String(notes[type]).trim()
  if (!text) return waterV3RenderTasks(req, res, ctx, { formType: type, formNotes: notes, noteError: type })
  const d = waterV3Session(req)
  d.waterV3Pending = d.waterV3Pending || {}
  d.waterV3Pending[ctx.c.id] = { type: type, note: text, dupOf: type === 'duplicate' ? dupOf : '' }
  req.session.save(function () { res.redirect('/WaterManagementV3/case/outcome?id=' + ctx.c.id) })
})
router.get('/WaterManagementV3/case/outcome', function (req, res) {
  const ctx = waterV3CaseOr(req, res, req.query.id)
  if (!ctx) return
  const pending = (waterV3Session(req).waterV3Pending || {})[ctx.c.id]
  if (ctx.final || !pending) return waterV3GoTasks(res, ctx.c.id)
  ctx.type = pending.type
  ctx.o = WATERV3_OUTCOMES[pending.type]
  ctx.note = pending.note
  ctx.dupOf = pending.dupOf || ''
  res.render('WaterManagementV3/case/outcome', ctx)
})
router.post('/WaterManagementV3/case/outcome', function (req, res) {
  const ctx = waterV3CaseOr(req, res, req.body.id)
  if (!ctx) return
  const d = waterV3Session(req)
  const pending = (d.waterV3Pending || {})[ctx.c.id]
  if (ctx.final || !pending) return waterV3GoTasks(res, ctx.c.id)
  const o = WATERV3_OUTCOMES[pending.type]
  const now = new Date()
  const noteId = String(now.getTime())
  const rec = { ts: now.getTime(), display: waterV3Stamp(now), iso: now.toISOString(), by: WATERV3_USER, note: pending.note, noteId: noteId }
  if (pending.dupOf) rec.duplicateOf = pending.dupOf
  d[o.store][ctx.c.id] = rec
  d.waterV3Notes[ctx.c.id] = [{ id: noteId, ts: rec.ts, display: rec.display, iso: rec.iso, reason: o.reason, note: (pending.dupOf ? 'Duplicate of ' + pending.dupOf + '. ' : '') + pending.note, by: WATERV3_USER, kind: o.kind }].concat(d.waterV3Notes[ctx.c.id] || [])
  delete d.waterV3Pending[ctx.c.id]
  d.waterV3Flash = ctx.c.id
  // The kit keeps sessions in files and writes them AFTER the redirect headers have
  // gone out, so the next request could arrive before the outcome is stored. Save
  // first, then redirect.
  req.session.save(function () { waterV3GoTasks(res, ctx.c.id) })
})
router.get('/WaterManagementV3/case/remove', function (req, res) {
  waterV3GoTasks(res, encodeURIComponent(req.query.id || ''))
})


// ----- the other tabs -----
router.get('/WaterManagementV3/case/application', function (req, res) {
  const ctx = waterV3CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementV3/case/application', Object.assign(ctx, require(waterV3AnswersPath).waterApplication(ctx.c)))
})
router.get('/WaterManagementV3/case/timeline', function (req, res) {
  const ctx = waterV3CaseOr(req, res, req.query.id)
  if (!ctx) return
  const c = ctx.c
  // Application received: the case's date at a made-up working-hours time.
  const h = ((parseInt(c.id, 10) * 2654435761) >>> 0) >>> 9
  const recv = new Date(grassDateVal(c.date))
  recv.setHours(8 + h % 9, (h >>> 4) % 60)
  const titles = { 'rejected-case': 'Application rejected', 'on-hold': 'Application put on hold for customer review', capped: 'Capped value set', rejected: 'Application rejected as a duplicate', removed: 'Application removed', withdrawn: 'Application withdrawn', progressed: 'Application progressed', note: 'Note added' }
  const events = ctx.notes.map(function (n) {
    return { title: titles[n.kind] || 'Note added', by: n.by, ts: n.ts, display: n.display, iso: n.iso, noteId: n.id }
  })
  // Progressed in bulk by Progress list (no note).
  if (ctx.outcome && ctx.outcome.type === 'progress' && !ctx.outcome.noteId) {
    events.push({ title: 'Application progressed', by: ctx.outcome.by, ts: ctx.outcome.ts, display: ctx.outcome.display, iso: ctx.outcome.iso })
  }
  if (ctx.seededWithdrawn) {
    // Withdrawn by the applicant a few days after it was received (made up from the ID).
    const w = new Date(recv.getTime() + (3 + (h >>> 3) % 20) * 86400000)
    w.setHours(9 + (h >>> 7) % 8, (h >>> 11) % 60)
    events.push({ title: 'Application withdrawn', by: 'the applicant', ts: w.getTime(), display: waterV3Stamp(w), iso: w.toISOString() })
  }
  events.push({ title: 'Application received', by: 'the applicant', ts: recv.getTime(), display: waterV3Stamp(recv), iso: recv.toISOString() })
  events.sort(function (a, b) { return b.ts - a.ts })
  ctx.events = events
  res.render('WaterManagementV3/case/timeline', ctx)
})
router.get('/WaterManagementV3/case/notes', function (req, res) {
  const ctx = waterV3CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementV3/case/notes', ctx)
})
router.get('/WaterManagementV3/case/add-note', function (req, res) {
  const ctx = waterV3CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementV3/case/add-note', ctx)
})
router.post('/WaterManagementV3/case/add-note', function (req, res) {
  const ctx = waterV3CaseOr(req, res, req.body.id)
  if (!ctx) return
  const text = String(req.body.noteText || '').trim()
  if (!text) {
    ctx.error = 'Enter a note'
    return res.render('WaterManagementV3/case/add-note', ctx)
  }
  const d = waterV3Session(req)
  const now = new Date()
  d.waterV3Notes[ctx.c.id] = [{ id: String(now.getTime()), ts: now.getTime(), display: waterV3Stamp(now), iso: now.toISOString(), reason: 'Note added', note: text, by: WATERV3_USER, kind: 'note' }].concat(d.waterV3Notes[ctx.c.id] || [])
  req.session.save(function () { res.redirect('/WaterManagementV3/case/notes?id=' + ctx.c.id) })
})

// ===== Water management V4 (copy of V3, issues with explicit Check complete; own routes, views and session keys) =====
// ============================================================
// Water management — caselist (200 cases, no paging, no assignment, three tabs).
// Search on Case ID or SBI. Cases are ranked by score (highest first, earliest
// application wins a tie); Cumulative value is the running total of Grant value down
// that ranking, so it stays fixed to each case when the table is re-sorted or
// searched. Data: data/water-management-cases.js.
// ============================================================
const waterV4CasesPath = path.join(__dirname, 'data', 'water-management-v4-cases.js')
// Three tabs over the same 200 cases (?tab=):
//   dedupe  (default) - applications on an SBI that has more than one case, grouped by
//                       SBI, no cumulative value; these open as cases (duplicate check)
//   ranking           - ranked by score with Cumulative value, the budget line and the
//                       Progress list button
//   all               - full case list, Grasslands columns (no assignment, so no Select
//                       or Assignee): ID, Business, SBI, Submitted, Value (£K), Stage, Status
// Statuses: Application received, Removed (session, not promoted),
// Withdrawn (data file, or a caseworker outcome in the session), Progressed (session, via
// the Progress list or a caseworker's Progress application outcome).
// The budgeting panel above the tabs is client-side (see the template).
const WATERV4_TABS = ['dedupe', 'ranking']
const WATERV4_SORT_KEYS = {
  dedupe: ['id', 'sbi', 'score', 'value', 'date', 'status'],
  ranking: ['id', 'sbi', 'score', 'value', 'cumulative', 'date'],
  all: ['id', 'business', 'sbi', 'date', 'value', 'stage', 'status']
}
const WATERV4_STATUS_TAG = { 'Application received': 'grey', 'Progressed': 'green', 'Withdrawn': 'yellow', 'Removed': 'red', 'Rejected as duplicate': 'red' }
// Ranking order: Application received first (the only ones that count towards the cumulative value
// and can be promoted), then the rest by status, each group by score. Scores are never changed by an outcome.
const WATERV4_STATUS_ORDER = ['Application received', 'Progressed', 'Rejected as duplicate', 'Removed', 'Withdrawn']
// Cap on the total grant value claimable by one SBI across all its applications.
const WATERV4_SBI_CAP = 200000
const WATERV4_DEFAULT_BUDGET = 5000000

function waterV4Maps (req) {
  const d = (req.session && req.session.data) || {}
  return { rejected: d.waterV4Rejected || {}, removed: d.waterV4Removed || {}, withdrawn: d.waterV4Withdrawn || {}, progressed: d.waterV4Progressed || {} }
}
function waterV4StatusOf (c, maps) {
  if (maps.rejected[c.id]) return 'Rejected as duplicate'
  if (maps.removed[c.id]) return 'Removed'
  if (c.status === 'Withdrawn' || maps.withdrawn[c.id]) return 'Withdrawn'
  if (maps.progressed[c.id]) return 'Progressed'
  return 'Application received'
}
// Every case, ranked: live applications (not Removed / Withdrawn) first by score
// (highest first, earliest date breaks a tie), then the ones out of the running.
// Cumulative value only counts live applications. Also the score tiers the budget
// panel needs (a tier is funded only if every case at that score fits).
function waterV4Ranked (req) {
  delete require.cache[require.resolve(waterV4CasesPath)]
  delete require.cache[require.resolve(waterV4AnswersPath)]
  const answers = require(waterV4AnswersPath)
  const maps = waterV4Maps(req)
  const cases = require(waterV4CasesPath).cases
  const sbiCount = {}
  cases.forEach(function (c) { sbiCount[c.sbi] = (sbiCount[c.sbi] || 0) + 1 })
  // A caseworker can enter a capped value for an application (never more than its grant value);
  // ranking, cumulative value and the SBI cap use it, the original value is kept alongside.
  const cappedMap = (req.session && req.session.data && req.session.data.waterV4Capped) || {}
  const effValue = function (c) { return cappedMap[c.id] ? cappedMap[c.id].value : c.value }
  const sbiLive = {}
  cases.forEach(function (c) { if (waterV4StatusOf(c, maps) === 'Application received') sbiLive[c.sbi] = (sbiLive[c.sbi] || 0) + effValue(c) })
  const rows = cases.map(function (c) {
    const status = waterV4StatusOf(c, maps)
    const live = status === 'Application received'
    return Object.assign({}, c, {
      dateVal: grassDateVal(c.date), status: status, tag: WATERV4_STATUS_TAG[status], live: live,
      removed: status === 'Removed' || status === 'Rejected as duplicate', multi: sbiCount[c.sbi] > 1,
      sbiTotal: sbiLive[c.sbi] || 0,
            value: effValue(c), originalValue: c.value, originalDisplay: wdGbp(c.value), capped: effValue(c) !== c.value,
      valueDisplay: wdGbp(effValue(c)), valueK: (effValue(c) / 1000).toFixed(1),
      stage: status === 'Progressed' ? 'Agreement' : (live ? 'Application' : '—')
    })
  })
  rows.sort(function (a, b) { return (WATERV4_STATUS_ORDER.indexOf(a.status) - WATERV4_STATUS_ORDER.indexOf(b.status)) || (b.score - a.score) || (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1) })
  let running = 0
  const tiers = []
  rows.forEach(function (r, i) {
    r.rank = i + 1
    if (!r.live) { r.cumulative = null; r.cumulativeDisplay = '–'; return }
    running += r.value
    r.cumulative = running
    r.cumulativeDisplay = wdGbp(running)
    const t = tiers[tiers.length - 1]
    if (t && t.score === r.score) { t.count++; t.cumulative = running } else tiers.push({ score: r.score, count: 1, cumulative: running })
  })
  return { rows: rows, tiers: tiers, answers: answers }
}
// What "within the budget" means for a budget: every live application at or above the
// lowest score whose whole tier fits.
// Attrition %: the number of cases that fit the budget (whole score groups) is increased by
// the attrition % (25% -> about a quarter more cases), then rounded to the nearest whole
// score group, so the line moves down. Alternatively a pass score can be set directly, which
// gives the same result as the attrition % that reaches it (the implied attrition).
// Never a split group; never fewer cases than the budget fits; never more than 100% extra.
function waterV4WithinBudget (base, budget, attrition, pass) {
  attrition = attrition || 0
  const tiers = base.tiers
  let k0 = 0
  while (k0 < tiers.length && tiers[k0].cumulative <= budget) k0++
  const cc = []
  tiers.reduce(function (n, t, idx) { n += t.count; cc[idx] = n; return n }, 0)
  const baseCount = k0 ? cc[k0 - 1] : 0
  let k = k0
  if (baseCount && pass !== null && pass !== undefined) {
    // cases at or above the pass score
    let idx = -1
    tiers.forEach(function (t, n) { if (t.score >= pass) idx = n })
    k = Math.max(k0, idx + 1)
  } else if (attrition && baseCount) {
    const target = baseCount * (1 + attrition / 100)
    let best = k0
    let bestDiff = Math.abs(baseCount - target)
    for (let t = k0; t < tiers.length; t++) {
      const diff = Math.abs(cc[t] - target)
      if (diff <= bestDiff) { best = t + 1; bestDiff = diff }
      if (cc[t] > target) break
    }
    k = best
  }
  while (k > k0 && baseCount && (cc[k - 1] / baseCount - 1) * 100 > 100) k--
  const impliedAttrition = baseCount && k ? Math.round((cc[k - 1] / baseCount - 1) * 100) : 0
  const minScore = k ? tiers[k - 1].score : null
  const within = minScore === null ? [] : base.rows.filter(function (r) { return r.live && r.score >= minScore })
  const allocated = k ? tiers[k - 1].cumulative : 0
  return {
    budget: budget, attrition: impliedAttrition, baseCount: baseCount, target: Math.round(baseCount * (1 + impliedAttrition / 100)),
    minScore: minScore, withinCount: within.length, allocated: allocated, unspent: budget - allocated,
    toProgress: within.filter(function (r) { return r.status === 'Application received' })
  }
}
function waterV4PassParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? null : n
}
function waterV4AttritionParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? 0 : Math.min(100, n)
}
function waterV4BudgetParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? WATERV4_DEFAULT_BUDGET : n
}
// Issues for Clean the list: one per SBI with more than one application. The caseworker sets an
// issue to Completed explicitly (Check complete); until then it is Not started (nothing labelled)
// or In progress (some labels saved, or re-opened).
function waterV4Issues (req, base) {
  const d = (req.session && req.session.data) || {}
  const labels = d.waterV4Labels || {}
  const st = d.waterV4IssueState || {}
  const issueMap = {}
  base.rows.forEach(function (r) { if (r.multi) (issueMap[r.sbi] = issueMap[r.sbi] || []).push(r) })
  return Object.keys(issueMap).sort().map(function (sbi) {
    const rs = issueMap[sbi]
    const set = rs.filter(function (r) { return labels[r.id] }).length
    const nNot = rs.filter(function (r) { return labels[r.id] === 'not-duplicate' }).length
    const nDup = rs.filter(function (r) { return String(labels[r.id] || '').indexOf('duplicate:') === 0 }).length
    return { sbi: sbi, business: base.answers.waterBusinessName(rs[0]), who: (d.waterV4Who || {})[sbi] || '', count: rs.length, nNotSet: rs.length - nNot - nDup, nNotDup: nNot, nDup: nDup, state: st[sbi] === 'complete' ? 'done' : ((set || st[sbi] === 'open') ? 'started' : 'new') }
  })
}
function waterV4View (req) {
  const d = req.session && req.session.data
  if (d) delete d.waterV4Flash // opening the list means a removal banner has gone
  const tab = WATERV4_TABS.indexOf(req.query.tab) === -1 ? 'dedupe' : req.query.tab
  const base = waterV4Ranked(req)
  let rows = base.rows.slice()
  if (tab === 'dedupe') rows = rows.filter(function (r) { return r.multi })
  if (tab === 'all') rows.forEach(function (r) { r.business = base.answers.waterBusinessName(r) })
  const search = (req.query.searchWater !== undefined ? req.query.searchWater : '').toString()
  const term = search.trim().toLowerCase()
  if (term) rows = rows.filter(function (r) { return r.id.indexOf(term) !== -1 || r.sbi.indexOf(term) !== -1 })
  // Default orders: ranking = the ranking itself, dedupe = grouped by SBI, all = by ID.
  const keys = WATERV4_SORT_KEYS[tab]
  const defaultSort = tab === 'ranking' ? 'rank' : (tab === 'dedupe' ? 'sbi' : 'id')
  const sort = keys.indexOf(req.query.sort) === -1 ? defaultSort : req.query.sort
  const dir = req.query.dir === 'desc' ? 'desc' : 'asc'
  if (sort !== 'rank') {
    const f = dir === 'desc' ? -1 : 1
    const val = function (r) {
      if (sort === 'date') return r.dateVal
      if (sort === 'value') return r.originalValue
      if (sort === 'cumulative') return r.cumulative === null ? Infinity : r.cumulative
      if (sort === 'business') return String(r.business).toLowerCase()
      return r[sort]
    }
    rows.sort(function (a, b) {
      const av = val(a); const bv = val(b)
      const c = av < bv ? -1 : av > bv ? 1 : 0
      // within a group (e.g. one SBI) show the best score first
      return c * f || (b.score - a.score) || (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1)
    })
  }
  const flash = d && d.waterV4ListFlash
  if (d) delete d.waterV4ListFlash
  // SBIs whose applications still in play add up to more than the cap. Whether it is an issue depends
  // on the line (only the applications inside it count), so the page works that out as the line moves.
  const capCandidates = []
  const bySbi = {}
  base.rows.forEach(function (r) { if (r.live) (bySbi[r.sbi] = bySbi[r.sbi] || []).push(r) })
  Object.keys(bySbi).forEach(function (sbi) {
    const rs = bySbi[sbi]
    if (rs.reduce(function (t, r) { return t + r.value }, 0) <= WATERV4_SBI_CAP) return
    capCandidates.push({ sbi: sbi, business: base.answers.waterBusinessName(rs[0]), cases: rs.map(function (r) { return { score: r.score, value: r.value } }) })
  })
  // The capped-value inputs show when the search is one SBI on the ranking tab.
  const capEdit = tab === 'ranking' && /^\d{9}$/.test(search.trim()) && rows.some(function (r) { return r.live })
  const capError = d && d.waterV4CapError
  // "Cleaning finished" is recorded once from Clean the list; the success banner shows once on Scoring and ranking.
  const cleaning = (d && d.waterV4CleaningFinished) || null
  const cleanFlash = !!(d && d.waterV4CleanFlash)
  if (d && tab === 'ranking') delete d.waterV4CleanFlash
  if (d) delete d.waterV4CapError
  // The Capped value column only appears once at least one application has a capped value.
  const anyCapped = base.rows.some(function (r) { return r.capped })
  // Readiness summary inputs: scores of applications still awaiting a decision, and SBIs with more than one of them.
  const liveScores = base.rows.filter(function (r) { return r.status === 'Application received' }).map(function (r) { return r.score })
  const multiSbis = []
  Object.keys(bySbi).forEach(function (sbi) { if (bySbi[sbi].length > 1) multiSbis.push(bySbi[sbi].map(function (r) { return r.score })) })
  // SBIs with more than one application, for the "Review a single SBI" autocomplete on Clean the list.
  const sbiOptions = []
  const seenOpt = {}
  base.rows.forEach(function (r) {
    if (!r.multi || seenOpt[r.sbi]) return
    seenOpt[r.sbi] = true
    sbiOptions.push({ sbi: r.sbi, business: base.answers.waterBusinessName(r) })
  })
  sbiOptions.sort(function (x, y) { return x.sbi < y.sbi ? -1 : 1 })
  const issues = waterV4Issues(req, base)
  const issuesDone = issues.filter(function (j) { return j.state === 'done' }).length
  return { issues: issues, issuesDone: issuesDone, sbiOptions: sbiOptions, cleaning: cleaning, cleanFlash: cleanFlash, liveScores: liveScores, multiSbis: multiSbis, anyCapped: anyCapped, capCandidates: capCandidates, capEdit: capEdit, capError: capError || null, cap: WATERV4_SBI_CAP, capDisplay: wdGbp(WATERV4_SBI_CAP), tab: tab, rows: rows, total: rows.length, sort: sort, dir: dir, search: search, tiers: base.tiers, defaultBudget: WATERV4_DEFAULT_BUDGET, flash: flash || null }
}
// Set a capped value for one application (from the SBI search results). Never more than its
// grant value; entering the grant value again removes the cap. Written to the case notes.
router.post('/WaterManagementV4/cap', function (req, res) {
  const ctx = waterV4CaseOr(req, res, req.body.id)
  if (!ctx) return
  const d = waterV4Session(req)
  const back = '/WaterManagementV4/caselist?tab=ranking&searchWater=' + encodeURIComponent(ctx.c.sbi)
  const raw = String(req.body.capped === undefined ? '' : req.body.capped).replace(/[^0-9]/g, '')
  const n = parseInt(raw, 10)
  if (ctx.final) return res.redirect(back)
  if (raw === '' || isNaN(n) || n > ctx.c.value) {
    d.waterV4CapError = { id: ctx.c.id, message: 'Enter a capped value for ' + ctx.c.id + ' of ' + wdGbp(ctx.c.value) + ' or less' }
    return req.session.save(function () { res.redirect(back) })
  }
  const now = new Date()
  const before = d.waterV4Capped[ctx.c.id] ? d.waterV4Capped[ctx.c.id].value : ctx.c.value
  if (n === ctx.c.value) delete d.waterV4Capped[ctx.c.id]
  else d.waterV4Capped[ctx.c.id] = { value: n, ts: now.getTime(), display: waterV4Stamp(now), iso: now.toISOString(), by: WATERV4_USER }
  if (n !== before) {
    d.waterV4Notes[ctx.c.id] = [{ id: String(now.getTime()), ts: now.getTime(), display: waterV4Stamp(now), iso: now.toISOString(), reason: 'Capped value set',
      note: n === ctx.c.value ? 'Cap removed: the capped value is back to the grant value of ' + wdGbp(n) : 'Capped value set to ' + wdGbp(n) + ' (grant value ' + wdGbp(ctx.c.value) + ')', by: WATERV4_USER, kind: 'capped' }].concat(d.waterV4Notes[ctx.c.id] || [])
  }
  req.session.save(function () { res.redirect(back) })
})
// An issue: the applications on one SBI with a Label dropdown each (Not set / Not duplicate / Duplicate with <case>).
// Two buttons: Check complete (confirmation page, then Completed) and Save progress. A Completed issue is
// read only, with Re-open checks.
function waterV4IssueRows (base, sbi) {
  return base.rows.filter(function (r) { return r.sbi === sbi && r.multi }).sort(function (a, b) { return a.id < b.id ? -1 : 1 })
}
// Who owns an issue: one of four caseworkers, or blank. Set on the issue page and saved with the labels.
const WATERV4_WHO = ['A Jones', 'M Walker', 'R Singh', 'T Okafor']
router.post('/WaterManagementV4/issue-who', function (req, res) {
  const d = req.session.data
  d.waterV4Who = d.waterV4Who || {}
  const sbi = String(req.body.sbi || '')
  const who = String(req.body.who || '')
  if (/^[0-9]+$/.test(sbi)) {
    if (WATERV4_WHO.indexOf(who) === -1) delete d.waterV4Who[sbi]
    else d.waterV4Who[sbi] = who
  }
  req.session.save(function () { res.redirect('/WaterManagementV4/caselist?tab=dedupe') })
})
// Compare every application on one SBI side by side (opens in a new tab from the issue).
router.get('/WaterManagementV4/compare', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterV4Ranked(req)
  const rows = base.rows.filter(function (r) { return r.sbi === sbi && r.multi }).sort(function (a, b) { return a.id < b.id ? -1 : 1 })
  if (!rows.length) return res.redirect('/WaterManagementV4/caselist?tab=dedupe')
  const compare = require('./data/water-compare.js').buildCompare(rows, require(waterV4AnswersPath).waterApplication)
  res.render('WaterManagementV4/compare', { sbi: sbi, business: base.answers.waterBusinessName(rows[0]), compare: compare })
})
router.get('/WaterManagementV4/issue', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterV4Ranked(req)
  const rows = waterV4IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementV4/caselist?tab=dedupe')
  const d = waterV4Session(req)
  rows.forEach(function (r) { r.label = d.waterV4Labels[r.id] || '' })
  res.render('WaterManagementV4/issue', { sbi: sbi, business: base.answers.waterBusinessName(rows[0]), rows: rows, complete: d.waterV4IssueState[sbi] === 'complete' })
})
router.post('/WaterManagementV4/issue', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterV4Session(req)
  const base = waterV4Ranked(req)
  const issueRows = waterV4IssueRows(base, sbi)
  if (!issueRows.length) return res.redirect('/WaterManagementV4/caselist?tab=dedupe')
  if (d.waterV4IssueState[sbi] === 'complete') return res.redirect('/WaterManagementV4/issue?sbi=' + sbi)
  issueRows.forEach(function (r) {
    const v = req.body['label-' + r.id]
    const other = String(v).indexOf('duplicate:') === 0 ? String(v).slice(10) : ''
    const valid = v === 'not-duplicate' || (other && other !== r.id && issueRows.some(function (x) { return x.id === other }))
    if (valid) d.waterV4Labels[r.id] = v
    else delete d.waterV4Labels[r.id]
  })
  const next = req.body.action === 'check' ? '/WaterManagementV4/issue-complete?sbi=' + sbi : '/WaterManagementV4/caselist?tab=dedupe'
  req.session.save(function () { res.redirect(next) })
})
// Check complete: always asks first, whatever state the issue is in.
router.get('/WaterManagementV4/issue-complete', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterV4Ranked(req)
  const rows = waterV4IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementV4/caselist?tab=dedupe')
  const d = waterV4Session(req)
  if (d.waterV4IssueState[sbi] === 'complete') return res.redirect('/WaterManagementV4/issue?sbi=' + sbi)
  const notSet = rows.filter(function (r) { return !d.waterV4Labels[r.id] })
  const dupOpen = rows.filter(function (r) { return String(d.waterV4Labels[r.id] || '').indexOf('duplicate:') === 0 && r.status !== 'Withdrawn' && r.status !== 'Rejected as duplicate' })
  res.render('WaterManagementV4/issue-complete', { sbi: sbi, business: base.answers.waterBusinessName(rows[0]), notSet: notSet, dupOpen: dupOpen })
})
router.post('/WaterManagementV4/issue-complete', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterV4Session(req)
  if (waterV4IssueRows(waterV4Ranked(req), sbi).length) d.waterV4IssueState[sbi] = 'complete'
  req.session.save(function () { res.redirect('/WaterManagementV4/caselist?tab=dedupe') })
})
// Re-open checks: back to In progress, no confirmation.
router.post('/WaterManagementV4/issue-reopen', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterV4Session(req)
  if (d.waterV4IssueState[sbi] === 'complete') d.waterV4IssueState[sbi] = 'open'
  req.session.save(function () { res.redirect('/WaterManagementV4/issue?sbi=' + encodeURIComponent(sbi)) })
})
router.get('/WaterManagementV4/caselist', function (req, res) {
  res.set('Cache-Control', 'no-store')
  res.render('WaterManagementV4/caselist', { view: waterV4View(req) })
})

// Progress list: moves every application currently within the budget (the budget the
// caseworker has set on the page) to Progressed. Confirmation page first.
router.get('/WaterManagementV4/progress-list', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const plan = waterV4WithinBudget(waterV4Ranked(req), waterV4BudgetParam(req.query.budget), waterV4AttritionParam(req.query.attrition), waterV4PassParam(req.query.pass))
  const openIssues = waterV4Issues(req, waterV4Ranked(req)).filter(function (i) { return i.state !== 'done' }).length
  res.render('WaterManagementV4/progress-list', { openIssues: openIssues, plan: plan, budgetDisplay: wdGbp(plan.budget), allocatedDisplay: wdGbp(plan.allocated), unspentDisplay: wdGbp(Math.abs(plan.unspent)) })
})
router.post('/WaterManagementV4/progress-list', function (req, res) {
  const plan = waterV4WithinBudget(waterV4Ranked(req), waterV4BudgetParam(req.body.budget), waterV4AttritionParam(req.body.attrition), waterV4PassParam(req.body.pass))
  const d = waterV4Session(req)
  d.waterV4Progressed = d.waterV4Progressed || {}
  const now = new Date()
  plan.toProgress.forEach(function (r) {
    d.waterV4Progressed[r.id] = { ts: now.getTime(), display: waterV4Stamp(now), iso: now.toISOString(), by: WATERV4_USER, budget: plan.budget, attrition: plan.attrition }
  })
  d.waterV4ListFlash = { count: plan.toProgress.length, budget: wdGbp(plan.budget), attrition: plan.attrition, minScore: plan.minScore }
  // Save before redirecting (the kit writes session files after the redirect goes out).
  req.session.save(function () { res.redirect('/WaterManagementV4/caselist?tab=ranking') })
})

// Application page for a case on the list (one accordion section per application
// question). All the made-up answers and scores come from
// data/water-management-answers.js, which also drives the caselist Score column.
const waterV4AnswersPath = path.join(__dirname, 'data', 'water-management-v4-answers.js')
// Old standalone application URL: every application is a case now, so open its tab.
router.get('/WaterManagementV4/application', function (req, res) {
  res.redirect('/WaterManagementV4/case/application?id=' + encodeURIComponent(req.query.id || ''))
})

// ============================================================
// Water management CASES (every one of the 200 applications).
// A case has Tasks / Application / Timeline / Notes, in the Grasslands order.
//   Tasks: a task list with ONE task, "Check for duplication" (decision: No duplicate ->
//   status Complete, Duplicate -> red Duplicate tag), then an Outcome with three options -
//   Remove application, Withdraw application, Progress application. An outcome does not
//   need the task to be done first (it can be done offline). Picking one reveals its
//   mandatory note on this Tasks screen; Continue opens a confirmation page showing the
//   note, and Confirm records it. An outcome is final: the case reloads as "Case removed / withdrawn /
//   progressed" with a success banner (shown once).
// Kept in the session:
//   data.waterV4Dup[id]       = { decision: 'duplicate' | 'no-duplicate', ts, display, iso, by }
//   data.waterV4Removed[id]   = outcome record  -> status Removed
//   data.waterV4Withdrawn[id] = outcome record  -> status Withdrawn
//   data.waterV4Progressed[id]= outcome record (or a bulk record from Progress list, no note)
//   data.waterV4Notes[id]     = [ { id, ts, display, iso, reason, note, by, kind } ]  newest first
// outcome record = { ts, display, iso, by, note, noteId }
// ============================================================
const WATERV4_USER = 'A Jones'
const WATERV4_OUTCOMES = {
  duplicate: {
    store: 'waterV4Rejected', kind: 'rejected', menu: 'Reject as duplicate', menuHint: 'Rejects it as a duplicate of another application, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to reject this application as a duplicate?',
    bullets: ['reject it as a duplicate', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for rejecting this application as a duplicate, for example which application it duplicates.',
    button: 'Confirm rejection', error: 'Enter a note explaining why you are rejecting this application as a duplicate',
    reason: 'Application rejected as a duplicate', title: 'Case rejected as a duplicate', done: 'rejected as a duplicate',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Rejected'
  },
  remove: {
    store: 'waterV4Removed', kind: 'removed', menu: 'Remove application', menuHint: 'Takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to remove this application?',
    bullets: ['take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for removing this application.',
    button: 'Confirm removal', error: 'Enter a note explaining why you are removing this application',
    reason: 'Application removed', title: 'Case removed', done: 'removed',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Removed'
  },
  withdraw: {
    store: 'waterV4Withdrawn', kind: 'withdrawn', menu: 'Withdraw application', menuHint: 'The applicant has withdrawn it. Takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to withdraw this application?',
    bullets: ['mark it as withdrawn', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for withdrawing this application.',
    button: 'Confirm withdrawal', error: 'Enter a note explaining why this application is being withdrawn',
    reason: 'Application withdrawn', title: 'Case withdrawn', done: 'withdrawn',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Withdrawn'
  },
  progress: {
    store: 'waterV4Progressed', kind: 'progressed', menu: 'Progress application', menuHint: 'Moves it to Progressed, the next stage',
    heading: 'Are you sure you want to progress this application?',
    bullets: ['move it to Progressed', 'move it on to the next stage (Agreement)', 'close the tasks on this case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for progressing this application.',
    button: 'Confirm progress', error: 'Enter a note explaining why you are progressing this application',
    reason: 'Application progressed', title: 'Case progressed', done: 'progressed',
    after: 'It has moved to the next stage. Your note has been saved.',
    summary: 'Progressed'
  }
}
function waterV4Stamp (d) {
  const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  let h = d.getHours()
  const ap = h >= 12 ? 'pm' : 'am'
  h = h % 12 || 12
  return d.getDate() + ' ' + m[d.getMonth()] + ' ' + d.getFullYear() + ' at ' + h + ':' + String(d.getMinutes()).padStart(2, '0') + ap
}
function waterV4Session (req) {
  const d = req.session.data
  d.waterV4Rejected = d.waterV4Rejected || {}
  d.waterV4Capped = d.waterV4Capped || {}
  d.waterV4Labels = d.waterV4Labels || {}
  d.waterV4IssueState = d.waterV4IssueState || {}
  d.waterV4Removed = d.waterV4Removed || {}
  d.waterV4Withdrawn = d.waterV4Withdrawn || {}
  d.waterV4Progressed = d.waterV4Progressed || {}
  d.waterV4Notes = d.waterV4Notes || {}
  return d
}
// Context for a case page (any of the 200 applications), or null for an unknown ID.
function waterV4CaseCtx (req, id) {
  delete require.cache[require.resolve(waterV4CasesPath)]
  delete require.cache[require.resolve(waterV4AnswersPath)]
  const answers = require(waterV4AnswersPath)
  const cases = require(waterV4CasesPath).cases
  const c = cases.find(function (x) { return x.id === id })
  if (!c) return null
  const d = waterV4Session(req)
  const maps = waterV4Maps(req)
  const others = cases.filter(function (x) { return x.sbi === c.sbi }).map(function (x) {
    const st = waterV4StatusOf(x, maps)
    // likely: the same score and grant value as this case (from the data, so it does not
    // change when a case is removed and shows as 0%)
    return { id: x.id, isThis: x.id === id, status: st, tag: WATERV4_STATUS_TAG[st] }
  })
  const caseStatus = waterV4StatusOf(c, maps)
  // The one outcome record this case has, if any (a bulk Progress list record has no note).
  let outcome = null
  if (caseStatus === 'Rejected as duplicate') outcome = Object.assign({ type: 'duplicate' }, d.waterV4Rejected[id])
  else if (caseStatus === 'Removed') outcome = Object.assign({ type: 'remove' }, d.waterV4Removed[id])
  else if (caseStatus === 'Withdrawn' && d.waterV4Withdrawn[id]) outcome = Object.assign({ type: 'withdraw' }, d.waterV4Withdrawn[id])
  else if (caseStatus === 'Progressed') outcome = Object.assign({ type: 'progress' }, d.waterV4Progressed[id])
  if (outcome && outcome.budget) outcome.budgetDisplay = wdGbp(outcome.budget)
  return {
    c: c, profile: answers.waterProfileFor(c), others: others, caseStatus: caseStatus,
    final: caseStatus !== 'Application received', outcome: outcome,
    seededWithdrawn: caseStatus === 'Withdrawn' && !d.waterV4Withdrawn[id],
    notes: d.waterV4Notes[id] || []
  }
}
function waterV4CaseOr (req, res, id) {
  res.set('Cache-Control', 'no-store')
  const ctx = waterV4CaseCtx(req, id)
  if (!ctx) res.redirect('/WaterManagementV4/caselist')
  return ctx
}
function waterV4GoTasks (res, id, extra) { res.redirect('/WaterManagementV4/case/tasks?id=' + id + (extra || '')) }

router.get('/WaterManagementV4/case/tasks', function (req, res) {
  const ctx = waterV4CaseOr(req, res, req.query.id)
  if (!ctx) return
  waterV4RenderTasks(req, res, ctx)
})
function waterV4RenderTasks (req, res, ctx, extra) {
  const d = waterV4Session(req)
  // The success banner belongs to the redirect straight after an outcome: show it once,
  // then clear the flag (and the page is no-store so Back never replays it).
  ctx.justDone = d.waterV4Flash === ctx.c.id
  delete d.waterV4Flash
  ctx.outcomeError = req.query.error === 'outcome'
  ctx.outcomes = WATERV4_OUTCOMES
  ctx.formType = ''      // the outcome picked when the form is shown again with an error
  ctx.formNotes = {}     // the notes typed so far, by outcome
  ctx.noteError = ''     // the outcome whose note is missing
  ctx.formDup = ''       // the duplicate application picked so far
  ctx.dupError = false   // Reject as duplicate without picking the duplicate application
  Object.assign(ctx, extra || {})
  res.render('WaterManagementV4/case/tasks', ctx)
}

// ----- the three outcomes -----
// 1. On Tasks the caseworker picks an outcome; each option reveals its note field (the
//    note is mandatory). 2. A confirmation page shows what will happen and the note.
//    3. Confirm records it. The chosen outcome + note wait in data.waterV4Pending[id].
router.post('/WaterManagementV4/case/outcome-choose', function (req, res) {
  const ctx = waterV4CaseOr(req, res, req.body.id)
  if (!ctx) return
  if (ctx.final) return waterV4GoTasks(res, ctx.c.id)
  const notes = { duplicate: req.body['note-duplicate'] || '', remove: req.body['note-remove'] || '', withdraw: req.body['note-withdraw'] || '', progress: req.body['note-progress'] || '' }
  const type = req.body.type
  if (!WATERV4_OUTCOMES[type]) return waterV4RenderTasks(req, res, ctx, { outcomeError: true, formNotes: notes })
  // Reject as duplicate also needs the other application of the SBI it duplicates.
  const dupOf = String(req.body['duplicate-of'] || '')
  if (type === 'duplicate' && !ctx.others.some(function (o) { return !o.isThis && o.id === dupOf })) {
    return waterV4RenderTasks(req, res, ctx, { formType: type, formNotes: notes, formDup: dupOf, dupError: true, noteError: String(notes[type]).trim() ? '' : type })
  }
  const text = String(notes[type]).trim()
  if (!text) return waterV4RenderTasks(req, res, ctx, { formType: type, formNotes: notes, formDup: dupOf, noteError: type })
  const d = waterV4Session(req)
  d.waterV4Pending = d.waterV4Pending || {}
  d.waterV4Pending[ctx.c.id] = { type: type, note: text, dupOf: type === 'duplicate' ? dupOf : '' }
  req.session.save(function () { res.redirect('/WaterManagementV4/case/outcome?id=' + ctx.c.id) })
})
router.get('/WaterManagementV4/case/outcome', function (req, res) {
  const ctx = waterV4CaseOr(req, res, req.query.id)
  if (!ctx) return
  const pending = (waterV4Session(req).waterV4Pending || {})[ctx.c.id]
  if (ctx.final || !pending) return waterV4GoTasks(res, ctx.c.id)
  ctx.type = pending.type
  ctx.o = WATERV4_OUTCOMES[pending.type]
  ctx.note = pending.note
  ctx.dupOf = pending.dupOf || ''
  res.render('WaterManagementV4/case/outcome', ctx)
})
router.post('/WaterManagementV4/case/outcome', function (req, res) {
  const ctx = waterV4CaseOr(req, res, req.body.id)
  if (!ctx) return
  const d = waterV4Session(req)
  const pending = (d.waterV4Pending || {})[ctx.c.id]
  if (ctx.final || !pending) return waterV4GoTasks(res, ctx.c.id)
  const o = WATERV4_OUTCOMES[pending.type]
  const now = new Date()
  const noteId = String(now.getTime())
  const rec = { ts: now.getTime(), display: waterV4Stamp(now), iso: now.toISOString(), by: WATERV4_USER, note: pending.note, noteId: noteId }
  if (pending.dupOf) rec.duplicateOf = pending.dupOf
  d[o.store][ctx.c.id] = rec
  d.waterV4Notes[ctx.c.id] = [{ id: noteId, ts: rec.ts, display: rec.display, iso: rec.iso, reason: o.reason, note: (pending.dupOf ? 'Duplicate of ' + pending.dupOf + '. ' : '') + pending.note, by: WATERV4_USER, kind: o.kind }].concat(d.waterV4Notes[ctx.c.id] || [])
  delete d.waterV4Pending[ctx.c.id]
  d.waterV4Flash = ctx.c.id
  // The kit keeps sessions in files and writes them AFTER the redirect headers have
  // gone out, so the next request could arrive before the outcome is stored. Save
  // first, then redirect.
  req.session.save(function () { waterV4GoTasks(res, ctx.c.id) })
})
router.get('/WaterManagementV4/case/remove', function (req, res) {
  waterV4GoTasks(res, encodeURIComponent(req.query.id || ''))
})


// ----- the other tabs -----
router.get('/WaterManagementV4/case/application', function (req, res) {
  const ctx = waterV4CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementV4/case/application', Object.assign(ctx, require(waterV4AnswersPath).waterApplication(ctx.c)))
})
router.get('/WaterManagementV4/case/timeline', function (req, res) {
  const ctx = waterV4CaseOr(req, res, req.query.id)
  if (!ctx) return
  const c = ctx.c
  // Application received: the case's date at a made-up working-hours time.
  const h = ((parseInt(c.id, 10) * 2654435761) >>> 0) >>> 9
  const recv = new Date(grassDateVal(c.date))
  recv.setHours(8 + h % 9, (h >>> 4) % 60)
  const titles = { capped: 'Capped value set', rejected: 'Application rejected as a duplicate', removed: 'Application removed', withdrawn: 'Application withdrawn', progressed: 'Application progressed', note: 'Note added' }
  const events = ctx.notes.map(function (n) {
    return { title: titles[n.kind] || 'Note added', by: n.by, ts: n.ts, display: n.display, iso: n.iso, noteId: n.id }
  })
  // Progressed in bulk by Progress list (no note).
  if (ctx.outcome && ctx.outcome.type === 'progress' && !ctx.outcome.noteId) {
    events.push({ title: 'Application progressed', by: ctx.outcome.by, ts: ctx.outcome.ts, display: ctx.outcome.display, iso: ctx.outcome.iso })
  }
  if (ctx.seededWithdrawn) {
    // Withdrawn by the applicant a few days after it was received (made up from the ID).
    const w = new Date(recv.getTime() + (3 + (h >>> 3) % 20) * 86400000)
    w.setHours(9 + (h >>> 7) % 8, (h >>> 11) % 60)
    events.push({ title: 'Application withdrawn', by: 'the applicant', ts: w.getTime(), display: waterV4Stamp(w), iso: w.toISOString() })
  }
  events.push({ title: 'Application received', by: 'the applicant', ts: recv.getTime(), display: waterV4Stamp(recv), iso: recv.toISOString() })
  events.sort(function (a, b) { return b.ts - a.ts })
  ctx.events = events
  res.render('WaterManagementV4/case/timeline', ctx)
})
router.get('/WaterManagementV4/case/notes', function (req, res) {
  const ctx = waterV4CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementV4/case/notes', ctx)
})
router.get('/WaterManagementV4/case/add-note', function (req, res) {
  const ctx = waterV4CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementV4/case/add-note', ctx)
})
router.post('/WaterManagementV4/case/add-note', function (req, res) {
  const ctx = waterV4CaseOr(req, res, req.body.id)
  if (!ctx) return
  const text = String(req.body.noteText || '').trim()
  if (!text) {
    ctx.error = 'Enter a note'
    return res.render('WaterManagementV4/case/add-note', ctx)
  }
  const d = waterV4Session(req)
  const now = new Date()
  d.waterV4Notes[ctx.c.id] = [{ id: String(now.getTime()), ts: now.getTime(), display: waterV4Stamp(now), iso: now.toISOString(), reason: 'Note added', note: text, by: WATERV4_USER, kind: 'note' }].concat(d.waterV4Notes[ctx.c.id] || [])
  req.session.save(function () { res.redirect('/WaterManagementV4/case/notes?id=' + ctx.c.id) })
})

// ===== Water management V1.1 (copy of V4, issues with explicit Check complete; own routes, views and session keys) =====
// ============================================================
// Water management — caselist (200 cases, no paging, no assignment, three tabs).
// Search on Case ID or SBI. Cases are ranked by score (highest first, earliest
// application wins a tie); Cumulative value is the running total of Grant value down
// that ranking, so it stays fixed to each case when the table is re-sorted or
// searched. Data: data/water-management-cases.js.
// ============================================================
const waterV11CasesPath = path.join(__dirname, 'data', 'water-management-v11-cases.js')
// Three tabs over the same 200 cases (?tab=):
//   dedupe  (default) - applications on an SBI that has more than one case, grouped by
//                       SBI, no cumulative value; these open as cases (duplicate check)
//   ranking           - ranked by score with Cumulative value, the budget line and the
//                       Progress list button
//   all               - full case list, Grasslands columns (no assignment, so no Select
//                       or Assignee): ID, Business, SBI, Submitted, Value (£K), Stage, Status
// Statuses: Application received; the five decisions a caseworker can make (Withdrawn, Withdrawn as
// duplicate, Rejected, Rejected as duplicate, Returned to customer); Withdrawn can also come from the data
// file; Progressed (session, only via the bulk Progress list: it is no longer a case decision).
// The budgeting panel above the tabs is client-side (see the template).
const WATERV11_TABS = ['dedupe', 'ranking']
const WATERV11_SORT_KEYS = {
  dedupe: ['id', 'sbi', 'score', 'value', 'date', 'status'],
  ranking: ['id', 'sbi', 'score', 'value', 'cumulative', 'date'],
  all: ['id', 'business', 'sbi', 'date', 'value', 'stage', 'status']
}
const WATERV11_STATUS_TAG = { 'Application received': 'grey', 'Progressed': 'green', 'Withdrawn': 'orange', 'Withdrawn as duplicate': 'orange', 'Rejected': 'red', 'Rejected as duplicate': 'red', 'Returned to customer': 'blue' }
// Ranking order: Application received first (the only ones that count towards the cumulative value
// and can be promoted), then the rest by status, each group by score. Scores are never changed by an outcome.
const WATERV11_STATUS_ORDER = ['Application received', 'Progressed', 'Returned to customer', 'Rejected as duplicate', 'Rejected', 'Withdrawn as duplicate', 'Withdrawn']
// Cap on the total grant value claimable by one SBI across all its applications.
const WATERV11_SBI_CAP = 300000
const WATERV11_DEFAULT_BUDGET = 5000000

function waterV11Maps (req) {
  const d = (req.session && req.session.data) || {}
  return { rejectedDup: d.waterV11Rejected || {}, rejected: d.waterV11Removed || {}, withdrawnDup: d.waterV11WithdrawnDup || {}, withdrawn: d.waterV11Withdrawn || {}, returned: d.waterV11Returned || {}, progressed: d.waterV11Progressed || {} }
}
function waterV11StatusOf (c, maps) {
  if (maps.rejectedDup[c.id]) return 'Rejected as duplicate'
  if (maps.rejected[c.id]) return 'Rejected'
  if (maps.returned[c.id]) return 'Returned to customer'
  if (maps.withdrawnDup[c.id]) return 'Withdrawn as duplicate'
  if (c.status === 'Withdrawn' || maps.withdrawn[c.id]) return 'Withdrawn'
  if (maps.progressed[c.id]) return 'Progressed'
  return 'Application received'
}
// Every case, ranked: live applications (not rejected, withdrawn or returned) first by score
// (highest first, earliest date breaks a tie), then the ones out of the running.
// Cumulative value only counts live applications. Also the score tiers the budget
// panel needs (a tier is funded only if every case at that score fits).
function waterV11Ranked (req) {
  delete require.cache[require.resolve(waterV11CasesPath)]
  delete require.cache[require.resolve(waterV11AnswersPath)]
  const answers = require(waterV11AnswersPath)
  const maps = waterV11Maps(req)
  // A late application (closedOnly) only exists once the application window has closed.
  const windowClosed = !!(req.session && req.session.data && req.session.data.waterV11Window === 'closed')
  const cases = require(waterV11CasesPath).cases.filter(function (c) { return !c.closedOnly || windowClosed })
  const sbiCount = {}
  cases.forEach(function (c) { sbiCount[c.sbi] = (sbiCount[c.sbi] || 0) + 1 })
  // Capping: the applications for one SBI can only add up to the cap (cumulatively, best score
  // first, earliest date breaking a tie). Applications still in play or already progressed take
  // part, so a capped value stays put once the list is progressed. Value is kept; the capped
  // value is what ranking and cumulative value use.
  const capped = {}
  const used = {}
  cases.filter(function (c) { const s = waterV11StatusOf(c, maps); return s === 'Application received' || s === 'Progressed' })
    .sort(function (a, b) { return (b.score - a.score) || (grassDateVal(a.date) - grassDateVal(b.date)) || (a.id < b.id ? -1 : 1) })
    .forEach(function (c) {
      const room = Math.max(0, WATERV11_SBI_CAP - (used[c.sbi] || 0))
      capped[c.id] = Math.min(c.value, room)
      used[c.sbi] = (used[c.sbi] || 0) + capped[c.id]
    })
  const effValue = function (c) { return capped[c.id] === undefined ? c.value : capped[c.id] }
  const rows = cases.map(function (c) {
    const status = waterV11StatusOf(c, maps)
    const live = status === 'Application received'
    return Object.assign({}, c, {
      dateVal: grassDateVal(c.date), status: status, tag: WATERV11_STATUS_TAG[status], live: live,
      removed: status === 'Rejected' || status === 'Rejected as duplicate', multi: sbiCount[c.sbi] > 1,
      value: effValue(c), originalValue: c.value, originalDisplay: wdGbp(c.value), capped: effValue(c) !== c.value,
      valueDisplay: wdGbp(effValue(c)), valueK: (effValue(c) / 1000).toFixed(1),
      stage: status === 'Progressed' ? 'Agreement' : (live ? 'Application' : '—')
    })
  })
  rows.sort(function (a, b) { return (WATERV11_STATUS_ORDER.indexOf(a.status) - WATERV11_STATUS_ORDER.indexOf(b.status)) || (b.score - a.score) || (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1) })
  let running = 0
  const tiers = []
  rows.forEach(function (r, i) {
    r.rank = i + 1
    if (!r.live) { r.cumulative = null; r.cumulativeDisplay = '–'; return }
    running += r.value
    r.cumulative = running
    r.cumulativeDisplay = wdGbp(running)
    const t = tiers[tiers.length - 1]
    if (t && t.score === r.score) { t.count++; t.cumulative = running } else tiers.push({ score: r.score, count: 1, cumulative: running })
  })
  return { rows: rows, tiers: tiers, answers: answers }
}
// What "within the budget" means for a budget: every live application at or above the
// lowest score whose whole tier fits.
// Attrition %: the number of cases that fit the budget (whole score groups) is increased by
// the attrition % (25% -> about a quarter more cases), then rounded to the nearest whole
// score group, so the line moves down. Alternatively a pass score can be set directly, which
// gives the same result as the attrition % that reaches it (the implied attrition).
// Never a split group; never fewer cases than the budget fits; never more than 100% extra.
function waterV11WithinBudget (base, budget, attrition, pass) {
  attrition = attrition || 0
  const tiers = base.tiers
  let k0 = 0
  while (k0 < tiers.length && tiers[k0].cumulative <= budget) k0++
  const cc = []
  tiers.reduce(function (n, t, idx) { n += t.count; cc[idx] = n; return n }, 0)
  const baseCount = k0 ? cc[k0 - 1] : 0
  let k = k0
  if (baseCount && pass !== null && pass !== undefined) {
    // cases at or above the pass score
    let idx = -1
    tiers.forEach(function (t, n) { if (t.score >= pass) idx = n })
    k = Math.max(k0, idx + 1)
  } else if (attrition && baseCount) {
    const target = baseCount * (1 + attrition / 100)
    let best = k0
    let bestDiff = Math.abs(baseCount - target)
    for (let t = k0; t < tiers.length; t++) {
      const diff = Math.abs(cc[t] - target)
      if (diff <= bestDiff) { best = t + 1; bestDiff = diff }
      if (cc[t] > target) break
    }
    k = best
  }
  while (k > k0 && baseCount && (cc[k - 1] / baseCount - 1) * 100 > 100) k--
  const impliedAttrition = baseCount && k ? Math.round((cc[k - 1] / baseCount - 1) * 100) : 0
  const minScore = k ? tiers[k - 1].score : null
  const within = minScore === null ? [] : base.rows.filter(function (r) { return r.live && r.score >= minScore })
  const allocated = k ? tiers[k - 1].cumulative : 0
  return {
    budget: budget, attrition: impliedAttrition, baseCount: baseCount, target: Math.round(baseCount * (1 + impliedAttrition / 100)),
    minScore: minScore, withinCount: within.length, allocated: allocated, unspent: budget - allocated,
    toProgress: within.filter(function (r) { return r.status === 'Application received' })
  }
}
function waterV11PassParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? null : n
}
function waterV11AttritionParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? 0 : Math.min(100, n)
}
function waterV11BudgetParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? WATERV11_DEFAULT_BUDGET : n
}
// Issues for Clean the list: one per SBI with more than one application. V1.1: labels are notes only and
// never change an issue's status. Four states: Not started; In progress (the Start button on the issue); Contacted customer (Contact customer button); Completed (Completed button).
// Re-open checks on a Completed issue puts it back to In progress.
function waterV11Issues (req, base) {
  const d = (req.session && req.session.data) || {}
  const st = d.waterV11IssueState || {}
  const issueMap = {}
  base.rows.forEach(function (r) { if (r.multi) (issueMap[r.sbi] = issueMap[r.sbi] || []).push(r) })
  return Object.keys(issueMap).sort().map(function (sbi) {
    const rs = issueMap[sbi]
    // Value of the applications still open: withdrawn and rejected (incl. as duplicate) cases are left out
    const liveValue = rs.filter(function (r) { return !/^(Withdrawn|Rejected)/.test(r.status) }).reduce(function (n, r) { return n + r.originalValue }, 0)
    // How many applications carry each tag, most used first
    const tagCount = {}
    rs.forEach(function (r) { waterV11Tags(d, r.id).forEach(function (x) { tagCount[x] = (tagCount[x] || 0) + 1 }) })
    const tags = Object.keys(tagCount).sort(function (x, y) { return (tagCount[y] - tagCount[x]) || (x < y ? -1 : 1) }).map(function (x) { return { tag: x, count: tagCount[x] } })
    return { sbi: sbi, tags: tags, business: base.answers.waterBusinessName(rs[0]), who: (d.waterV11Who || {})[sbi] || '', count: rs.length, valueDisplay: wdGbp(liveValue), state: st[sbi] === 'complete' ? 'done' : (st[sbi] === 'contacted' ? 'contacted' : (st[sbi] === 'open' ? 'started' : 'new')) }
  })
}
// Window closed scenario: the cleaning from the window-open state is done (duplicates rejected, issues
// owned and completed) and only the late application on SBI 613048257 is left open. Switching back to
// Window open takes the seeded work out again so that state starts with three open issues.
const WATERV11_SEED = {
  rejected: { '300245': '301489', '301085': '301489', '300348': '301305', '300819': '301483' },
  who: { '244666513': 'M Walker', '824231248': 'R Singh', '613048257': 'A Jones' },
  state: { '244666513': 'complete', '824231248': 'complete', '613048257': 'open' }
}
function waterV11SeedWindow (req, state) {
  const d = waterV11Session(req)
  const cases = require(waterV11CasesPath).cases
  const idOf = function (seed) { const c = cases.filter(function (x) { return String(x.seed) === seed })[0]; return c ? c.id : null }
  if (state === 'closed' && !d.waterV11ClosedSeeded) {
    const now = new Date()
    d.waterV11ClosedSeeded = true
    Object.keys(WATERV11_SEED.rejected).forEach(function (seed) {
      const id = idOf(seed)
      if (!id || d.waterV11Removed[id]) return
      const note = 'Duplicate of ' + idOf(WATERV11_SEED.rejected[seed]) + ' found while cleaning the list.'
      d.waterV11Removed[id] = { ts: now.getTime(), display: waterV11Stamp(now), iso: now.toISOString(), by: WATERV11_USER, note: note, noteId: 'seed' + id }
      d.waterV11Notes[id] = [{ id: 'seed' + id, ts: now.getTime(), display: waterV11Stamp(now), iso: now.toISOString(), reason: 'Application rejected', note: note, by: WATERV11_USER, kind: 'rejected' }].concat(d.waterV11Notes[id] || [])
      d.waterV11Labels[id] = ['duplicate']
    })
    d.waterV11Who = d.waterV11Who || {}
    Object.keys(WATERV11_SEED.who).forEach(function (sbi) { if (!d.waterV11Who[sbi]) d.waterV11Who[sbi] = WATERV11_SEED.who[sbi] })
    Object.keys(WATERV11_SEED.state).forEach(function (sbi) { if (!d.waterV11IssueState[sbi]) d.waterV11IssueState[sbi] = WATERV11_SEED.state[sbi] })
  } else if (state === 'open' && d.waterV11ClosedSeeded) {
    d.waterV11ClosedSeeded = false
    Object.keys(WATERV11_SEED.rejected).forEach(function (seed) {
      const id = idOf(seed)
      if (!id) return
      delete d.waterV11Removed[id]; delete d.waterV11Notes[id]; delete d.waterV11Labels[id]
    })
    Object.keys(WATERV11_SEED.who).forEach(function (sbi) { delete (d.waterV11Who || {})[sbi] })
    Object.keys(WATERV11_SEED.state).forEach(function (sbi) { delete d.waterV11IssueState[sbi] })
  }
}
function waterV11View (req) {
  const d = req.session && req.session.data
  if (d) delete d.waterV11Flash // opening the list means a removal banner has gone
  if (d && (req.query.window === 'open' || req.query.window === 'closed')) {
    d.waterV11Window = req.query.window
    waterV11SeedWindow(req, req.query.window)
  }
  const tab = WATERV11_TABS.indexOf(req.query.tab) === -1 ? 'dedupe' : req.query.tab
  const base = waterV11Ranked(req)
  let rows = base.rows.slice()
  if (tab === 'dedupe') rows = rows.filter(function (r) { return r.multi })
  if (tab === 'all') rows.forEach(function (r) { r.business = base.answers.waterBusinessName(r) })
  const search = (req.query.searchWater !== undefined ? req.query.searchWater : '').toString()
  const term = search.trim().toLowerCase()
  if (term) rows = rows.filter(function (r) { return r.id.indexOf(term) !== -1 || r.sbi.indexOf(term) !== -1 })
  // Default orders: ranking = the ranking itself, dedupe = grouped by SBI, all = by ID.
  const keys = WATERV11_SORT_KEYS[tab]
  const defaultSort = tab === 'ranking' ? 'rank' : (tab === 'dedupe' ? 'sbi' : 'id')
  const sort = keys.indexOf(req.query.sort) === -1 ? defaultSort : req.query.sort
  const dir = req.query.dir === 'desc' ? 'desc' : 'asc'
  if (sort !== 'rank') {
    const f = dir === 'desc' ? -1 : 1
    const val = function (r) {
      if (sort === 'date') return r.dateVal
      if (sort === 'value') return r.originalValue
      if (sort === 'cumulative') return r.cumulative === null ? Infinity : r.cumulative
      if (sort === 'business') return String(r.business).toLowerCase()
      return r[sort]
    }
    rows.sort(function (a, b) {
      const av = val(a); const bv = val(b)
      const c = av < bv ? -1 : av > bv ? 1 : 0
      // within a group (e.g. one SBI) show the best score first
      return c * f || (b.score - a.score) || (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1)
    })
  }
  const flash = d && d.waterV11ListFlash
  if (d) delete d.waterV11ListFlash
  // The state of the application window: 'open' (inputs can change, the list cannot be progressed)
  // or 'closed' (the modelled list can be progressed). Set from the index links, then remembered.
  const windowState = (d && d.waterV11Window) || 'open'
  // SBIs where capping has occurred (the applications add up to more than the cap).
  const bySbi = {}
  base.rows.forEach(function (r) { if (r.live) (bySbi[r.sbi] = bySbi[r.sbi] || []).push(r) })
  const cappedSbis = []
  const capSeen = {}
  base.rows.forEach(function (r) {
    if (!r.capped || capSeen[r.sbi]) return
    capSeen[r.sbi] = true
    const rs = base.rows.filter(function (x) { return x.sbi === r.sbi && (x.live || x.status === 'Progressed') })
    cappedSbis.push({
      sbi: r.sbi, business: base.answers.waterBusinessName(r), count: rs.length,
      cappedCount: rs.filter(function (x) { return x.capped }).length,
      totalDisplay: wdGbp(rs.reduce(function (t, x) { return t + x.originalValue }, 0)),
      cappedTotalDisplay: wdGbp(rs.reduce(function (t, x) { return t + x.value }, 0))
    })
  })
  cappedSbis.sort(function (a, b) { return a.sbi < b.sbi ? -1 : 1 })
  // "Cleaning finished" is recorded once from Clean the list; the success banner shows once on Scoring and ranking.
  const cleaning = (d && d.waterV11CleaningFinished) || null
  const cleanFlash = !!(d && d.waterV11CleanFlash)
  if (d && tab === 'ranking') delete d.waterV11CleanFlash
  // Readiness summary inputs: scores of applications still awaiting a decision, and SBIs with more than one of them.
  const liveScores = base.rows.filter(function (r) { return r.status === 'Application received' }).map(function (r) { return r.score })
  const multiSbis = []
  Object.keys(bySbi).forEach(function (sbi) { if (bySbi[sbi].length > 1) multiSbis.push(bySbi[sbi].map(function (r) { return r.score })) })
  // SBIs with more than one application, for the "Review a single SBI" autocomplete on Clean the list.
  const sbiOptions = []
  const seenOpt = {}
  base.rows.forEach(function (r) {
    if (!r.multi || seenOpt[r.sbi]) return
    seenOpt[r.sbi] = true
    sbiOptions.push({ sbi: r.sbi, business: base.answers.waterBusinessName(r) })
  })
  sbiOptions.sort(function (x, y) { return x.sbi < y.sbi ? -1 : 1 })
  // Every SBI on the list, for the search autocomplete on Model the list.
  const allSbiOptions = []
  const seenAll = {}
  base.rows.forEach(function (r) {
    if (seenAll[r.sbi]) return
    seenAll[r.sbi] = true
    allSbiOptions.push({ sbi: r.sbi, business: base.answers.waterBusinessName(r) })
  })
  allSbiOptions.sort(function (x, y) { return x.sbi < y.sbi ? -1 : 1 })
  const issues = waterV11Issues(req, base)
  const issuesDone = issues.filter(function (j) { return j.state === 'done' }).length
  return { issues: issues, issuesDone: issuesDone, sbiOptions: sbiOptions, cleaning: cleaning, cleanFlash: cleanFlash, liveScores: liveScores, multiSbis: multiSbis, openIssues: issues.length - issuesDone, allSbiOptions: allSbiOptions, cappedSbis: cappedSbis, windowState: windowState, cap: WATERV11_SBI_CAP, capDisplay: wdGbp(WATERV11_SBI_CAP), tab: tab, rows: rows, total: rows.length, sort: sort, dir: dir, search: search, tiers: base.tiers, defaultBudget: WATERV11_DEFAULT_BUDGET, flash: flash || null }
}
// An issue: the applications on one SBI with a Label dropdown each (Not set / Not duplicate / Duplicate with <case>).
// Two buttons: Check complete (confirmation page, then Completed) and Save progress. A Completed issue is
// read only, with Re-open checks.
function waterV11IssueRows (base, sbi) {
  return base.rows.filter(function (r) { return r.sbi === sbi && r.multi }).sort(function (a, b) { return (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1) })
}
// Who owns an issue: one of four caseworkers, or blank. Set on the issue page and saved with the labels.
const WATERV11_WHO = ['A Jones', 'M Walker', 'R Singh', 'T Okafor']
// Assign screen (same pattern as Grasslands): tick issues on Clean the list, choose Assign, pick a caseworker.
function waterV11SelectedSbis (req) {
  const v = req.query.sbi
  return (Array.isArray(v) ? v : (v ? [v] : [])).map(String).filter(function (x) { return /^[0-9]+$/.test(x) })
}
router.get('/WaterManagementV11/issue-assign', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const ids = waterV11SelectedSbis(req)
  const picked = waterV11Issues(req, waterV11Ranked(req)).filter(function (j) { return ids.indexOf(j.sbi) !== -1 })
  const selected = picked.map(function (j) {
    return Object.assign({}, j, { removeIds: picked.filter(function (o) { return o.sbi !== j.sbi }).map(function (o) { return o.sbi }) })
  })
  res.render('WaterManagementV11/assign', { openIssues: waterV11Issues(req, waterV11Ranked(req)).filter(function (j) { return j.state !== 'done' }).length, selected: selected, caseworkers: WATERV11_WHO, anyAssigned: selected.some(function (j) { return j.who }) })
})
router.get('/WaterManagementV11/issue-assign-confirm', function (req, res) {
  const d = req.session.data
  d.waterV11Who = d.waterV11Who || {}
  const who = String(req.query.assignee || '')
  if (WATERV11_WHO.indexOf(who) !== -1) waterV11SelectedSbis(req).forEach(function (sbi) { d.waterV11Who[sbi] = who })
  req.session.save(function () { res.redirect('/WaterManagementV11/caselist?tab=dedupe') })
})
// Compare every application on one SBI side by side (opens in a new tab from the issue).
router.get('/WaterManagementV11/compare', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterV11Ranked(req)
  const rows = waterV11IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementV11/caselist?tab=dedupe')
  const compare = require('./data/water-compare.js').buildCompare(rows, require(waterV11AnswersPath).waterApplication)
  res.render('WaterManagementV11/compare', { sbi: sbi, business: base.answers.waterBusinessName(rows[0]), compare: compare })
})
// Download the same comparison as a CSV: one row per question, one column per application.
router.get('/WaterManagementV11/compare.csv', function (req, res) {
  const sbi = String(req.query.sbi || '')
  const base = waterV11Ranked(req)
  const rows = waterV11IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementV11/caselist?tab=dedupe')
  const compare = require('./data/water-compare.js').buildCompare(rows, require(waterV11AnswersPath).waterApplication)
  const clean = function (v) {
    if (v === null || v === undefined) return 'Not asked'
    return String(v).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&middot;/g, '-').replace(/&nbsp;/g, ' ').replace(/&pound;/g, '£').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').trim()
  }
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Section', 'Question'].concat(compare.cases.map(function (c) { return 'Case ' + c.id })).map(q).join(',')]
  compare.sections.forEach(function (sec) {
    sec.rows.forEach(function (r) { lines.push([sec.title, r.label].concat(r.values.map(clean)).map(q).join(',')) })
  })
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="compare-sbi-' + sbi + '.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.get('/WaterManagementV11/issue', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterV11Ranked(req)
  const rows = waterV11IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementV11/caselist?tab=dedupe')
  const d = waterV11Session(req)
  rows.forEach(function (r) { r.tags = waterV11Tags(d, r.id) })
  // What each application is asking to build, from its application data (shown in the issue table).
  const waterApp = require(waterV11AnswersPath).waterApplication
  rows.forEach(function (r) {
    const app = waterApp(r)
    const resType = app.items.chosen.filter(function (x) { return /reservoir/i.test(x) })[0]
    r.reservoir = app.items.reservoir ? (resType || 'Reservoir') + ', ' + app.items.reservoir : ''
    r.tank = app.items.tank || ''
    r.pipework = app.items.main || ''
    r.sources = (app.waterSources || []).join(', ')
    r.loc = app.loc
  })
  // Capping issue: the open applications on this SBI (not withdrawn or rejected) add up to more than the £300K cap
  const openTotal = rows.filter(function (r) { return !/^(Withdrawn|Rejected)/.test(r.status) }).reduce(function (n, r) { return n + r.originalValue }, 0)
  res.render('WaterManagementV11/issue', { openIssues: waterV11Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, capping: openTotal > WATERV11_SBI_CAP, openTotalDisplay: wdGbp(openTotal), sbi: sbi, business: base.answers.waterBusinessName(rows[0]), started: d.waterV11IssueState[sbi] === 'open', rows: rows, issueLabel: d.waterV11IssueLabels[sbi] || '', complete: d.waterV11IssueState[sbi] === 'complete', contacted: d.waterV11IssueState[sbi] === 'contacted', who: (d.waterV11Who || {})[sbi] || '' })
})
// Tags (V1.1, was Label): free text, any number per application. Added from the "Add tags" area under the row
// (a comma separates several) and removed with the cross in the tag. They never change a status.
function waterV11Tags (d, id) {
  const v = (d.waterV11Labels || {})[id]
  return Array.isArray(v) ? v : (v ? [v] : [])
}
router.post('/WaterManagementV11/issue-label', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterV11Session(req)
  const rows = waterV11IssueRows(waterV11Ranked(req), sbi)
  const id = String(req.body.id || '')
  if (rows.length && d.waterV11IssueState[sbi] !== 'complete' && rows.some(function (r) { return r.id === id })) {
    const tags = waterV11Tags(d, id).slice()
    String(req.body.label || '').split(',').forEach(function (x) {
      const text = x.trim().slice(0, 40)
      if (text && tags.indexOf(text) === -1 && tags.length < 10) tags.push(text)
    })
    d.waterV11Labels[id] = tags
  }
  req.session.save(function () { res.redirect('/WaterManagementV11/issue?sbi=' + encodeURIComponent(sbi)) })
})
// Issue-level label (under the case table): same rules, one per SBI.
router.post('/WaterManagementV11/issue-label-issue', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterV11Session(req)
  const text = String(req.body.label || '').trim().slice(0, 40)
  if (waterV11IssueRows(waterV11Ranked(req), sbi).length && d.waterV11IssueState[sbi] !== 'complete' && text) d.waterV11IssueLabels[sbi] = text
  req.session.save(function () { res.redirect('/WaterManagementV11/issue?sbi=' + encodeURIComponent(sbi)) })
})
router.get('/WaterManagementV11/issue-label-issue-remove', function (req, res) {
  const sbi = String(req.query.sbi || '')
  const d = waterV11Session(req)
  if (d.waterV11IssueState[sbi] !== 'complete') delete d.waterV11IssueLabels[sbi]
  req.session.save(function () { res.redirect('/WaterManagementV11/issue?sbi=' + encodeURIComponent(sbi)) })
})
router.get('/WaterManagementV11/issue-label-remove', function (req, res) {
  const sbi = String(req.query.sbi || '')
  const d = waterV11Session(req)
  const id = String(req.query.id || '')
  if (d.waterV11IssueState[sbi] !== 'complete' && waterV11IssueRows(waterV11Ranked(req), sbi).some(function (r) { return r.id === id })) {
    const left = waterV11Tags(d, id).filter(function (x) { return x !== String(req.query.tag || '') })
    if (left.length) d.waterV11Labels[id] = left
    else delete d.waterV11Labels[id]
  }
  req.session.save(function () { res.redirect('/WaterManagementV11/issue?sbi=' + encodeURIComponent(sbi)) })
})
// Start: Not started -> In progress. Only then are Contact customer and Completed offered.
router.post('/WaterManagementV11/issue-start', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterV11Session(req)
  if (waterV11IssueRows(waterV11Ranked(req), sbi).length && !d.waterV11IssueState[sbi]) d.waterV11IssueState[sbi] = 'open'
  req.session.save(function () { res.redirect('/WaterManagementV11/issue?sbi=' + encodeURIComponent(sbi)) })
})
// Contact customer: the issue moves to Contacted customer. After that only Completed is left.
router.post('/WaterManagementV11/issue-contact', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterV11Session(req)
  if (waterV11IssueRows(waterV11Ranked(req), sbi).length && d.waterV11IssueState[sbi] === 'open') d.waterV11IssueState[sbi] = 'contacted'
  req.session.save(function () { res.redirect('/WaterManagementV11/issue?sbi=' + encodeURIComponent(sbi)) })
})
// Completed: always asks first, whatever state the issue is in.
router.get('/WaterManagementV11/issue-complete', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterV11Ranked(req)
  const rows = waterV11IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementV11/caselist?tab=dedupe')
  const d = waterV11Session(req)
  if (d.waterV11IssueState[sbi] === 'complete') return res.redirect('/WaterManagementV11/issue?sbi=' + sbi)
  res.render('WaterManagementV11/issue-complete', { openIssues: waterV11Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, sbi: sbi, business: base.answers.waterBusinessName(rows[0]) })
})
router.post('/WaterManagementV11/issue-complete', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterV11Session(req)
  if (waterV11IssueRows(waterV11Ranked(req), sbi).length) d.waterV11IssueState[sbi] = 'complete'
  req.session.save(function () { res.redirect('/WaterManagementV11/caselist?tab=dedupe') })
})
// Re-open checks: back to In progress, no confirmation.
router.post('/WaterManagementV11/issue-reopen', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterV11Session(req)
  if (d.waterV11IssueState[sbi] === 'complete') d.waterV11IssueState[sbi] = 'open'
  req.session.save(function () { res.redirect('/WaterManagementV11/issue?sbi=' + encodeURIComponent(sbi)) })
})
// Start page for the Water grant: budget stats and bar, the number of cleaning issues, a link to the tabbed page.
router.get('/WaterManagementV11/start', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const view = waterV11View(req)
  const counts = { new: 0, started: 0, contacted: 0, done: 0 }
  view.issues.forEach(function (j) { counts[j.state] = (counts[j.state] || 0) + 1 })
  res.render('WaterManagementV11/start', { view: view, counts: counts })
})
router.get('/WaterManagementV11/caselist', function (req, res) {
  res.set('Cache-Control', 'no-store')
  res.render('WaterManagementV11/caselist', { view: waterV11View(req) })
})

// Progress list: moves every application currently within the budget (the budget the
// caseworker has set on the page) to Progressed. Confirmation page first.
// Download the modelled list as a CSV: every case in ranking order with the budget line the page is
// showing (budget, attrition and pass score come from the page, as they do for Progress list).
router.get('/WaterManagementV11/ranking.csv', function (req, res) {
  const base = waterV11Ranked(req)
  const plan = waterV11WithinBudget(base, waterV11BudgetParam(req.query.budget), waterV11AttritionParam(req.query.attrition), waterV11PassParam(req.query.pass))
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Rank', 'Case ID', 'SBI', 'Score (%)', 'Grant value', 'Capped value', 'Cumulative value', 'Date', 'Status', 'Within the budget line'].map(q).join(',')]
  base.rows.forEach(function (r) {
    const inLine = r.live && plan.minScore !== null && r.score >= plan.minScore
    lines.push([r.rank, r.id, r.sbi, r.score, r.originalValue, r.capped ? r.value : '', r.cumulative === null ? '' : r.cumulative, r.date, r.status, r.live ? (inLine ? 'Yes' : 'No') : ''].map(q).join(','))
  })
  lines.push('')
  lines.push([q('Total budget'), q(plan.budget), q('Allocated'), q(plan.allocated), q('Minimum score'), q(plan.minScore === null ? '' : plan.minScore)].join(','))
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="scoring-and-ranking.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.get('/WaterManagementV11/progress-list', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const plan = waterV11WithinBudget(waterV11Ranked(req), waterV11BudgetParam(req.query.budget), waterV11AttritionParam(req.query.attrition), waterV11PassParam(req.query.pass))
  const issues = waterV11Issues(req, waterV11Ranked(req))
  const open = issues.filter(function (j) { return j.state !== 'done' })
  res.render('WaterManagementV11/progress-list', { openIssues: open.length, totalIssues: issues.length, plan: plan, budgetDisplay: wdGbp(plan.budget), allocatedDisplay: wdGbp(plan.allocated), unspentDisplay: wdGbp(Math.abs(plan.unspent)) })
})
// CSV of the applications the confirmation page is about to progress (same budget, attrition, pass and minimum score).
router.get('/WaterManagementV11/progress-list.csv', function (req, res) {
  const base = waterV11Ranked(req)
  const plan = waterV11WithinBudget(base, waterV11BudgetParam(req.query.budget), waterV11AttritionParam(req.query.attrition), waterV11PassParam(req.query.pass))
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Rank', 'Case ID', 'SBI', 'Business', 'Score (%)', 'Value (GBP)', 'Capped value (GBP)', 'Cumulative value (GBP)', 'Date', 'Reservoir', 'Water storage tank', 'Distribution main', 'Total item cost (GBP)', 'Items'].join(',')]
  plan.toProgress.forEach(function (r) {
    const it = base.answers.waterApplication(r).items
    lines.push([r.rank, r.id, r.sbi, q(base.answers.waterBusinessName(r)), r.score, r.originalValue, r.capped ? r.value : '', r.cumulative, q(r.date), q(it.reservoir || ''), q(it.tank || ''), q(it.main || ''), it.rawTotal, q((it.lines || []).join(';\n'))].join(','))
  })
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="applications-to-progress.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.post('/WaterManagementV11/progress-list', function (req, res) {
  const plan = waterV11WithinBudget(waterV11Ranked(req), waterV11BudgetParam(req.body.budget), waterV11AttritionParam(req.body.attrition), waterV11PassParam(req.body.pass))
  const d = waterV11Session(req)
  d.waterV11Progressed = d.waterV11Progressed || {}
  const now = new Date()
  plan.toProgress.forEach(function (r) {
    d.waterV11Progressed[r.id] = { ts: now.getTime(), display: waterV11Stamp(now), iso: now.toISOString(), by: WATERV11_USER, budget: plan.budget, attrition: plan.attrition }
  })
  d.waterV11ListFlash = { count: plan.toProgress.length, budget: wdGbp(plan.budget), attrition: plan.attrition, minScore: plan.minScore }
  // Save before redirecting (the kit writes session files after the redirect goes out).
  req.session.save(function () { res.redirect('/WaterManagementV11/caselist?tab=ranking') })
})

// Application page for a case on the list (one accordion section per application
// question). All the made-up answers and scores come from
// data/water-management-answers.js, which also drives the caselist Score column.
const waterV11AnswersPath = path.join(__dirname, 'data', 'water-management-v11-answers.js')
// Old standalone application URL: every application is a case now, so open its tab.
router.get('/WaterManagementV11/application', function (req, res) {
  res.redirect('/WaterManagementV11/case/application?id=' + encodeURIComponent(req.query.id || ''))
})

// ============================================================
// Water management CASES (every one of the 200 applications).
// A case has Tasks / Application / Timeline / Notes, in the Grasslands order.
//   Tasks: a task list with ONE task, "Check for duplication" (decision: No duplicate ->
//   status Complete, Duplicate -> red Duplicate tag), then an Outcome with three options -
//   Remove application, Withdraw application, Progress application. An outcome does not
//   need the task to be done first (it can be done offline). Picking one reveals its
//   mandatory note on this Tasks screen; Continue opens a confirmation page showing the
//   note, and Confirm records it. An outcome is final: the case reloads as "Case removed / withdrawn /
//   progressed" with a success banner (shown once).
// Kept in the session:
//   data.waterV11Dup[id]       = { decision: 'duplicate' | 'no-duplicate', ts, display, iso, by }
//   data.waterV11Removed[id]   = outcome record  -> status Rejected
//   data.waterV11Rejected[id]  = outcome record  -> status Rejected as duplicate
//   data.waterV11WithdrawnDup[id] -> Withdrawn as duplicate;  data.waterV11Returned[id] -> Returned to customer
//   data.waterV11Withdrawn[id] = outcome record  -> status Withdrawn
//   data.waterV11Progressed[id]= outcome record (or a bulk record from Progress list, no note)
//   data.waterV11Notes[id]     = [ { id, ts, display, iso, reason, note, by, kind } ]  newest first
// outcome record = { ts, display, iso, by, note, noteId }
// ============================================================
const WATERV11_USER = 'A Jones'
const WATERV11_OUTCOMES = {
  withdraw: {
    store: 'waterV11Withdrawn', kind: 'withdrawn', menu: 'Withdraw application', menuHint: 'The applicant has withdrawn it. Takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to withdraw this application?',
    bullets: ['mark it as withdrawn', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for withdrawing this application.',
    button: 'Confirm withdrawal', error: 'Enter a note explaining why this application is being withdrawn',
    reason: 'Application withdrawn', title: 'Case withdrawn', done: 'withdrawn',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Withdrawn'
  },
  withdrawdup: {
    store: 'waterV11WithdrawnDup', kind: 'withdrawn-duplicate', menu: 'Withdraw as duplicate', menuHint: 'The applicant has withdrawn it because it is a duplicate. Takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to withdraw this application as a duplicate?',
    bullets: ['mark it as withdrawn as a duplicate', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for withdrawing this application as a duplicate.',
    button: 'Confirm withdrawal', error: 'Enter a note explaining why this application is being withdrawn as a duplicate',
    reason: 'Application withdrawn as a duplicate', title: 'Case withdrawn as a duplicate', done: 'withdrawn as a duplicate',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Withdrawn'
  },
  reject: {
    store: 'waterV11Removed', kind: 'rejected', menu: 'Reject application', menuHint: 'Rejects it, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to reject this application?',
    bullets: ['reject the application', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for rejecting this application.',
    button: 'Confirm rejection', error: 'Enter a note explaining why you are rejecting this application',
    reason: 'Application rejected', title: 'Case rejected', done: 'rejected',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Rejected'
  },
  rejectdup: {
    store: 'waterV11Rejected', kind: 'rejected-duplicate', menu: 'Reject as duplicate', menuHint: 'Rejects it as a duplicate, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to reject this application as a duplicate?',
    bullets: ['reject it as a duplicate', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for rejecting this application as a duplicate.',
    button: 'Confirm rejection', error: 'Enter a note explaining why you are rejecting this application as a duplicate',
    reason: 'Application rejected as a duplicate', title: 'Case rejected as a duplicate', done: 'rejected as a duplicate',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Rejected'
  },
  return: {
    store: 'waterV11Returned', kind: 'returned', menu: 'Return to customer', menuHint: 'Sends it back to the customer, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to return this application to the customer?',
    bullets: ['return the application to the customer', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for returning this application to the customer.',
    button: 'Confirm return', error: 'Enter a note explaining why you are returning this application to the customer',
    reason: 'Application returned to customer', title: 'Case returned to customer', done: 'returned to the customer',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Returned'
  },
  // Not a decision a caseworker can make: only used to describe a case moved on by the bulk Progress list.
  progress: { store: 'waterV11Progressed', kind: 'progressed', title: 'Case progressed', done: 'progressed', after: 'It has moved to the next stage.', summary: 'Progressed' }
}
// The decisions offered on a case, in the order shown.
const WATERV11_MENU = ['withdraw', 'reject', 'return']
function waterV11Stamp (d) {
  const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  let h = d.getHours()
  const ap = h >= 12 ? 'pm' : 'am'
  h = h % 12 || 12
  return d.getDate() + ' ' + m[d.getMonth()] + ' ' + d.getFullYear() + ' at ' + h + ':' + String(d.getMinutes()).padStart(2, '0') + ap
}
function waterV11Session (req) {
  const d = req.session.data
  d.waterV11Rejected = d.waterV11Rejected || {}
  d.waterV11Capped = d.waterV11Capped || {}
  d.waterV11Labels = d.waterV11Labels || {}
  d.waterV11IssueState = d.waterV11IssueState || {}
  d.waterV11IssueLabels = d.waterV11IssueLabels || {}
  d.waterV11Removed = d.waterV11Removed || {}
  d.waterV11WithdrawnDup = d.waterV11WithdrawnDup || {}
  d.waterV11Returned = d.waterV11Returned || {}
  d.waterV11Withdrawn = d.waterV11Withdrawn || {}
  d.waterV11Progressed = d.waterV11Progressed || {}
  d.waterV11Notes = d.waterV11Notes || {}
  return d
}
// Context for a case page (any of the 200 applications), or null for an unknown ID.
function waterV11CaseCtx (req, id) {
  delete require.cache[require.resolve(waterV11CasesPath)]
  delete require.cache[require.resolve(waterV11AnswersPath)]
  const answers = require(waterV11AnswersPath)
  const cases = require(waterV11CasesPath).cases
  const c = cases.find(function (x) { return x.id === id })
  if (!c) return null
  const d = waterV11Session(req)
  const maps = waterV11Maps(req)
  const others = cases.filter(function (x) { return x.sbi === c.sbi }).map(function (x) {
    const st = waterV11StatusOf(x, maps)
    // likely: the same score and grant value as this case (from the data, so it does not
    // change when a case is removed and shows as 0%)
    return { id: x.id, isThis: x.id === id, status: st, tag: WATERV11_STATUS_TAG[st] }
  })
  const caseStatus = waterV11StatusOf(c, maps)
  // The one outcome record this case has, if any (a bulk Progress list record has no note).
  let outcome = null
  const typeOf = { 'Rejected as duplicate': 'rejectdup', 'Rejected': 'reject', 'Returned to customer': 'return', 'Withdrawn as duplicate': 'withdrawdup', 'Progressed': 'progress' }
  if (typeOf[caseStatus]) outcome = Object.assign({ type: typeOf[caseStatus] }, d[WATERV11_OUTCOMES[typeOf[caseStatus]].store][id])
  else if (caseStatus === 'Withdrawn' && d.waterV11Withdrawn[id]) outcome = Object.assign({ type: 'withdraw' }, d.waterV11Withdrawn[id])
  if (outcome && outcome.budget) outcome.budgetDisplay = wdGbp(outcome.budget)
  return {
    c: c, profile: answers.waterProfileFor(c), others: others, caseStatus: caseStatus,
    final: caseStatus !== 'Application received', outcome: outcome,
    seededWithdrawn: caseStatus === 'Withdrawn' && !d.waterV11Withdrawn[id],
    notes: d.waterV11Notes[id] || []
  }
}
function waterV11CaseOr (req, res, id) {
  res.set('Cache-Control', 'no-store')
  const ctx = waterV11CaseCtx(req, id)
  if (!ctx) res.redirect('/WaterManagementV11/caselist')
  return ctx
}
function waterV11GoTasks (res, id, extra) { res.redirect('/WaterManagementV11/case/tasks?id=' + id + (extra || '')) }

router.get('/WaterManagementV11/case/tasks', function (req, res) {
  const ctx = waterV11CaseOr(req, res, req.query.id)
  if (!ctx) return
  waterV11RenderTasks(req, res, ctx)
})
function waterV11RenderTasks (req, res, ctx, extra) {
  const d = waterV11Session(req)
  // The success banner belongs to the redirect straight after an outcome: show it once,
  // then clear the flag (and the page is no-store so Back never replays it).
  ctx.justDone = d.waterV11Flash === ctx.c.id
  delete d.waterV11Flash
  ctx.outcomeError = req.query.error === 'outcome'
  ctx.outcomes = WATERV11_OUTCOMES
  ctx.menu = WATERV11_MENU
  ctx.formType = ''      // the outcome picked when the form is shown again with an error
  ctx.formNotes = {}     // the notes typed so far, by outcome
  ctx.noteError = ''     // the outcome whose note is missing
  Object.assign(ctx, extra || {})
  res.render('WaterManagementV11/case/tasks', ctx)
}

// ----- the three outcomes -----
// 1. On Tasks the caseworker picks an outcome; each option reveals its note field (the
//    note is mandatory). 2. A confirmation page shows what will happen and the note.
//    3. Confirm records it. The chosen outcome + note wait in data.waterV11Pending[id].
router.post('/WaterManagementV11/case/outcome-choose', function (req, res) {
  const ctx = waterV11CaseOr(req, res, req.body.id)
  if (!ctx) return
  if (ctx.final) return waterV11GoTasks(res, ctx.c.id)
  const notes = {}
  WATERV11_MENU.forEach(function (k) { notes[k] = req.body['note-' + k] || '' })
  const type = req.body.type
  if (WATERV11_MENU.indexOf(type) === -1) return waterV11RenderTasks(req, res, ctx, { outcomeError: true, formNotes: notes })
  const text = String(notes[type]).trim()
  if (!text) return waterV11RenderTasks(req, res, ctx, { formType: type, formNotes: notes, noteError: type })
  const d = waterV11Session(req)
  d.waterV11Pending = d.waterV11Pending || {}
  d.waterV11Pending[ctx.c.id] = { type: type, note: text }
  req.session.save(function () { res.redirect('/WaterManagementV11/case/outcome?id=' + ctx.c.id) })
})
router.get('/WaterManagementV11/case/outcome', function (req, res) {
  const ctx = waterV11CaseOr(req, res, req.query.id)
  if (!ctx) return
  const pending = (waterV11Session(req).waterV11Pending || {})[ctx.c.id]
  if (ctx.final || !pending) return waterV11GoTasks(res, ctx.c.id)
  ctx.type = pending.type
  ctx.o = WATERV11_OUTCOMES[pending.type]
  ctx.note = pending.note
  res.render('WaterManagementV11/case/outcome', ctx)
})
router.post('/WaterManagementV11/case/outcome', function (req, res) {
  const ctx = waterV11CaseOr(req, res, req.body.id)
  if (!ctx) return
  const d = waterV11Session(req)
  const pending = (d.waterV11Pending || {})[ctx.c.id]
  if (ctx.final || !pending) return waterV11GoTasks(res, ctx.c.id)
  const o = WATERV11_OUTCOMES[pending.type]
  const now = new Date()
  const noteId = String(now.getTime())
  const rec = { ts: now.getTime(), display: waterV11Stamp(now), iso: now.toISOString(), by: WATERV11_USER, note: pending.note, noteId: noteId }
  d[o.store][ctx.c.id] = rec
  d.waterV11Notes[ctx.c.id] = [{ id: noteId, ts: rec.ts, display: rec.display, iso: rec.iso, reason: o.reason, note: pending.note, by: WATERV11_USER, kind: o.kind }].concat(d.waterV11Notes[ctx.c.id] || [])
  delete d.waterV11Pending[ctx.c.id]
  d.waterV11Flash = ctx.c.id
  // The kit keeps sessions in files and writes them AFTER the redirect headers have
  // gone out, so the next request could arrive before the outcome is stored. Save
  // first, then redirect.
  req.session.save(function () { waterV11GoTasks(res, ctx.c.id) })
})
router.get('/WaterManagementV11/case/remove', function (req, res) {
  waterV11GoTasks(res, encodeURIComponent(req.query.id || ''))
})


// ----- the other tabs -----
router.get('/WaterManagementV11/case/application', function (req, res) {
  const ctx = waterV11CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementV11/case/application', Object.assign(ctx, require(waterV11AnswersPath).waterApplication(ctx.c)))
})
router.get('/WaterManagementV11/case/timeline', function (req, res) {
  const ctx = waterV11CaseOr(req, res, req.query.id)
  if (!ctx) return
  const c = ctx.c
  // Application received: the case's date at a made-up working-hours time.
  const h = ((c.seed * 2654435761) >>> 0) >>> 9
  const recv = new Date(grassDateVal(c.date))
  recv.setHours(8 + h % 9, (h >>> 4) % 60)
  const titles = { capped: 'Capped value set', 'rejected-duplicate': 'Application rejected as a duplicate', rejected: 'Application rejected', 'withdrawn-duplicate': 'Application withdrawn as a duplicate', returned: 'Application returned to customer', withdrawn: 'Application withdrawn', progressed: 'Application progressed', note: 'Note added' }
  const events = ctx.notes.map(function (n) {
    return { title: titles[n.kind] || 'Note added', by: n.by, ts: n.ts, display: n.display, iso: n.iso, noteId: n.id }
  })
  // Progressed in bulk by Progress list (no note).
  if (ctx.outcome && ctx.outcome.type === 'progress' && !ctx.outcome.noteId) {
    events.push({ title: 'Application progressed', by: ctx.outcome.by, ts: ctx.outcome.ts, display: ctx.outcome.display, iso: ctx.outcome.iso })
  }
  if (ctx.seededWithdrawn) {
    // Withdrawn by the applicant a few days after it was received (made up from the ID).
    const w = new Date(recv.getTime() + (3 + (h >>> 3) % 20) * 86400000)
    w.setHours(9 + (h >>> 7) % 8, (h >>> 11) % 60)
    events.push({ title: 'Application withdrawn', by: 'the applicant', ts: w.getTime(), display: waterV11Stamp(w), iso: w.toISOString() })
  }
  events.push({ title: 'Application received', by: 'the applicant', ts: recv.getTime(), display: waterV11Stamp(recv), iso: recv.toISOString() })
  events.sort(function (a, b) { return b.ts - a.ts })
  ctx.events = events
  res.render('WaterManagementV11/case/timeline', ctx)
})
router.get('/WaterManagementV11/case/notes', function (req, res) {
  const ctx = waterV11CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementV11/case/notes', ctx)
})
router.get('/WaterManagementV11/case/add-note', function (req, res) {
  const ctx = waterV11CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementV11/case/add-note', ctx)
})
router.post('/WaterManagementV11/case/add-note', function (req, res) {
  const ctx = waterV11CaseOr(req, res, req.body.id)
  if (!ctx) return
  const text = String(req.body.noteText || '').trim()
  if (!text) {
    ctx.error = 'Enter a note'
    return res.render('WaterManagementV11/case/add-note', ctx)
  }
  const d = waterV11Session(req)
  const now = new Date()
  d.waterV11Notes[ctx.c.id] = [{ id: String(now.getTime()), ts: now.getTime(), display: waterV11Stamp(now), iso: now.toISOString(), reason: 'Note added', note: text, by: WATERV11_USER, kind: 'note' }].concat(d.waterV11Notes[ctx.c.id] || [])
  req.session.save(function () { res.redirect('/WaterManagementV11/case/notes?id=' + ctx.c.id) })
})

// ===== Water management V1.0, REFERENCE: do not change (folder and URLs keep the V12 name; own routes, views and session keys) =====
// ============================================================
// Water management — caselist (200 cases, no paging, no assignment, three tabs).
// Search on Case ID or SBI. Cases are ranked by score (highest first, earliest
// application wins a tie); Cumulative value is the running total of Grant value down
// that ranking, so it stays fixed to each case when the table is re-sorted or
// searched. Data: data/water-management-cases.js.
// ============================================================
const waterV12CasesPath = path.join(__dirname, 'data', 'water-management-v12-cases.js')
// Three tabs over the same 200 cases (?tab=):
//   dedupe  (default) - applications on an SBI that has more than one case, grouped by
//                       SBI, no cumulative value; these open as cases (duplicate check)
//   ranking           - ranked by score with Cumulative value, the budget line and the
//                       Progress list button
//   all               - full case list, Grasslands columns (no assignment, so no Select
//                       or Assignee): ID, Business, SBI, Submitted, Value (£K), Stage, Status
// Statuses: Application received; the five decisions a caseworker can make (Withdrawn, Withdrawn as
// duplicate, Rejected, Rejected as duplicate, Returned to customer); Withdrawn can also come from the data
// file; Progressed (session, only via the bulk Progress list: it is no longer a case decision).
// The budgeting panel above the tabs is client-side (see the template).
const WATERV12_TABS = ['dedupe', 'ranking', 'all']
const WATERV12_SORT_KEYS = {
  dedupe: ['id', 'sbi', 'score', 'value', 'date', 'status'],
  ranking: ['id', 'sbi', 'score', 'value', 'cumulative', 'date'],
  all: ['id', 'business', 'sbi', 'date', 'value', 'stage', 'status']
}
const WATERV12_STATUS_TAG = { 'Application received': 'grey', 'Progressed': 'green', 'Withdrawn': 'orange', 'Withdrawn as duplicate': 'orange', 'Rejected': 'red', 'Rejected as duplicate': 'red', 'Returned to customer': 'blue' }
// Ranking order: Application received first (the only ones that count towards the cumulative value
// and can be promoted), then the rest by status, each group by score. Scores are never changed by an outcome.
const WATERV12_STATUS_ORDER = ['Application received', 'Progressed', 'Returned to customer', 'Rejected as duplicate', 'Rejected', 'Withdrawn as duplicate', 'Withdrawn']
// Cap on the total grant value claimable by one SBI across all its applications.
const WATERV12_SBI_CAP = 300000
const WATERV12_DEFAULT_BUDGET = 5000000

// The application window. Open (the start): only the 45 applications marked early: true in the data file. Closed (the
// footer link): every application, including the late one. Case and issue states carry over from open to closed; the
// one exception is in waterV12CloseWindow. res.locals.waterV12Scenario ('early' / 'current') tells the templates which
// data is showing (footer text and the saved modelling settings).
function waterV12WindowClosed (req) {
  return !!(req.session && req.session.data && req.session.data.waterV12Window === 'closed')
}
function waterV12ScenarioCases (req) {
  const cases = require(waterV12CasesPath).cases
  return waterV12WindowClosed(req) ? cases : cases.filter(function (c) { return c.early })
}
// Closing the window brings in new applications. A Resolved issue that gets a new one goes back to In progress with
// the same assignee. Everything else (including the notes on the earlier cases) stays as it was.
function waterV12CloseWindow (req) {
  if (waterV12WindowClosed(req)) return
  const d = waterV12Session(req)
  const added = require(waterV12CasesPath).cases.filter(function (c) { return !c.early })
  added.forEach(function (c) {
    if (d.waterV12IssueState[c.sbi] === 'complete') d.waterV12IssueState[c.sbi] = 'open'
  })
  d.waterV12Window = 'closed'
}
router.use('/WaterManagementV12', function (req, res, next) {
  res.locals.waterV12Scenario = waterV12WindowClosed(req) ? 'current' : 'early'
  next()
})
router.get('/WaterManagementV12/window-closed', function (req, res) {
  waterV12CloseWindow(req)
  // Stay on the start page or a list tab.
  const from = String(req.get('referer') || '')
  const to = /\/WaterManagementV12\/start/.test(from) ? 'start' : 'caselist?tab=' + (/tab=all/.test(from) ? 'all' : (/tab=ranking/.test(from) ? 'ranking' : 'dedupe'))
  req.session.save(function () { res.redirect('/WaterManagementV12/' + to) })
})
function waterV12Maps (req) {
  const d = (req.session && req.session.data) || {}
  return { rejectedDup: d.waterV12Rejected || {}, rejected: d.waterV12Removed || {}, withdrawnDup: d.waterV12WithdrawnDup || {}, withdrawn: d.waterV12Withdrawn || {}, returned: d.waterV12Returned || {}, progressed: d.waterV12Progressed || {} }
}
function waterV12StatusOf (c, maps) {
  if (maps.rejectedDup[c.id]) return 'Rejected as duplicate'
  if (maps.rejected[c.id]) return 'Rejected'
  if (maps.returned[c.id]) return 'Returned to customer'
  if (maps.withdrawnDup[c.id]) return 'Withdrawn as duplicate'
  if (c.status === 'Withdrawn' || maps.withdrawn[c.id]) return 'Withdrawn'
  if (maps.progressed[c.id]) return 'Progressed'
  return 'Application received'
}
// Whether a ranked row belongs on Model the list: anything not withdrawn or rejected.
function waterV12InModel (r) {
  return !/^(Withdrawn|Rejected)/.test(r.status)
}
// Every case, ranked: live applications (not rejected, withdrawn or returned) first by score
// (highest first, earliest date breaks a tie), then the ones out of the running.
// Cumulative value only counts live applications. Also the score tiers the budget
// panel needs (a tier is funded only if every case at that score fits).
function waterV12Ranked (req) {
  delete require.cache[require.resolve(waterV12CasesPath)]
  delete require.cache[require.resolve(waterV12AnswersPath)]
  const answers = require(waterV12AnswersPath)
  const maps = waterV12Maps(req)
  // A late application (closedOnly) only exists once the application window has closed.
  const windowClosed = !!(req.session && req.session.data && req.session.data.waterV12Window === 'closed')
  const cases = waterV12ScenarioCases(req).filter(function (c) { return !c.closedOnly || windowClosed })
  const sbiCount = {}
  cases.forEach(function (c) { sbiCount[c.sbi] = (sbiCount[c.sbi] || 0) + 1 })
  // Capping: the applications for one SBI can only add up to the cap (cumulatively, best score
  // first, earliest date breaking a tie). Applications still in play or already progressed take
  // part, so a capped value stays put once the list is progressed. Value is kept; the capped
  // value is what ranking and cumulative value use.
  const capped = {}
  const used = {}
  cases.filter(function (c) { const s = waterV12StatusOf(c, maps); return s === 'Application received' || s === 'Progressed' })
    .sort(function (a, b) { return (b.score - a.score) || (grassDateVal(a.date) - grassDateVal(b.date)) || (a.id < b.id ? -1 : 1) })
    .forEach(function (c) {
      const room = Math.max(0, WATERV12_SBI_CAP - (used[c.sbi] || 0))
      capped[c.id] = Math.min(c.value, room)
      used[c.sbi] = (used[c.sbi] || 0) + capped[c.id]
    })
  const effValue = function (c) { return capped[c.id] === undefined ? c.value : capped[c.id] }
  const rows = cases.map(function (c) {
    const status = waterV12StatusOf(c, maps)
    const live = status === 'Application received'
    return Object.assign({}, c, {
      dateVal: grassDateVal(c.date), status: status, tag: WATERV12_STATUS_TAG[status], live: live,
      removed: status === 'Rejected' || status === 'Rejected as duplicate', multi: sbiCount[c.sbi] > 1,
      value: effValue(c), originalValue: c.value, originalDisplay: wdGbp(c.value), capped: effValue(c) !== c.value,
      valueDisplay: wdGbp(effValue(c)), valueK: (effValue(c) / 1000).toFixed(1),
      stage: status === 'Progressed' ? 'Agreement' : (live ? 'Application' : '—')
    })
  })
  rows.sort(function (a, b) { return (WATERV12_STATUS_ORDER.indexOf(a.status) - WATERV12_STATUS_ORDER.indexOf(b.status)) || (b.score - a.score) || (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1) })
  let running = 0
  const tiers = []
  rows.forEach(function (r, i) {
    r.rank = i + 1
    if (!r.live) { r.cumulative = null; r.cumulativeDisplay = '–'; return }
    running += r.value
    r.cumulative = running
    r.cumulativeDisplay = wdGbp(running)
    const t = tiers[tiers.length - 1]
    if (t && t.score === r.score) { t.count++; t.cumulative = running } else tiers.push({ score: r.score, count: 1, cumulative: running })
  })
  return { rows: rows, tiers: tiers, answers: answers }
}
// What "within the budget" means for a budget: every live application at or above the
// lowest score whose whole tier fits.
// Attrition %: the number of cases that fit the budget (whole score groups) is increased by
// the attrition % (25% -> about a quarter more cases), then rounded to the nearest whole
// score group, so the line moves down. Alternatively a pass score can be set directly, which
// gives the same result as the attrition % that reaches it (the implied attrition).
// Never a split group; never fewer cases than the budget fits; never more than 100% extra.
function waterV12WithinBudget (base, budget, attrition, pass) {
  attrition = attrition || 0
  const tiers = base.tiers
  let k0 = 0
  while (k0 < tiers.length && tiers[k0].cumulative <= budget) k0++
  const cc = []
  tiers.reduce(function (n, t, idx) { n += t.count; cc[idx] = n; return n }, 0)
  const baseCount = k0 ? cc[k0 - 1] : 0
  let k = k0
  if (baseCount && pass !== null && pass !== undefined) {
    // cases at or above the pass score
    let idx = -1
    tiers.forEach(function (t, n) { if (t.score >= pass) idx = n })
    k = Math.max(k0, idx + 1)
  } else if (attrition && baseCount) {
    const target = baseCount * (1 + attrition / 100)
    let best = k0
    let bestDiff = Math.abs(baseCount - target)
    for (let t = k0; t < tiers.length; t++) {
      const diff = Math.abs(cc[t] - target)
      if (diff <= bestDiff) { best = t + 1; bestDiff = diff }
      if (cc[t] > target) break
    }
    k = best
  }
  while (k > k0 && baseCount && (cc[k - 1] / baseCount - 1) * 100 > 100) k--
  const impliedAttrition = baseCount && k ? Math.round((cc[k - 1] / baseCount - 1) * 100) : 0
  const minScore = k ? tiers[k - 1].score : null
  const within = minScore === null ? [] : base.rows.filter(function (r) { return r.live && r.score >= minScore })
  const allocated = k ? tiers[k - 1].cumulative : 0
  return {
    budget: budget, attrition: impliedAttrition, baseCount: baseCount, target: Math.round(baseCount * (1 + impliedAttrition / 100)),
    minScore: minScore, withinCount: within.length, allocated: allocated, unspent: budget - allocated,
    toProgress: within.filter(function (r) { return r.status === 'Application received' })
  }
}
function waterV12PassParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? null : n
}
function waterV12AttritionParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? 0 : Math.min(100, n)
}
function waterV12BudgetParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? WATERV12_DEFAULT_BUDGET : n
}
// Issues for Clean the list: one per SBI with more than one application. Four states: Not started; In progress (the Set to In progress button on the issue); Contacted customer (Contact customer button); Completed (Completed button).
// Re-open checks on a Completed issue puts it back to In progress.
function waterV12Issues (req, base) {
  const d = (req.session && req.session.data) || {}
  const st = d.waterV12IssueState || {}
  const issueMap = {}
  base.rows.forEach(function (r) { if (r.multi) (issueMap[r.sbi] = issueMap[r.sbi] || []).push(r) })
  return Object.keys(issueMap).sort().map(function (sbi) {
    const rs = issueMap[sbi]
    // Value of the applications still open: withdrawn and rejected (incl. as duplicate) cases are left out
    const liveValue = rs.filter(function (r) { return !/^(Withdrawn|Rejected)/.test(r.status) }).reduce(function (n, r) { return n + r.originalValue }, 0)
    // e.g. '2 withdrawn, 1 rejected', shown after the number of applications
    const outNote = ['Withdrawn', 'Rejected'].map(function (word) {
      const n = rs.filter(function (r) { return r.status.indexOf(word) === 0 }).length
      return n ? n + ' ' + word.toLowerCase() : ''
    }).filter(Boolean).join(', ')
    return { sbi: sbi, business: base.answers.waterBusinessName(rs[0]), who: (d.waterV12Who || {})[sbi] || '', count: rs.length, outNote: outNote, valueDisplay: wdGbp(liveValue), state: st[sbi] === 'complete' ? 'done' : (st[sbi] === 'contacted' ? 'contacted' : (st[sbi] === 'open' ? 'started' : 'new')) }
  })
}
// Window closed scenario: the cleaning from the window-open state is done (duplicates rejected, issues
// owned and completed) and only the late application on SBI 613048257 is left open. Switching back to
// Window open takes the seeded work out again so that state starts with three open issues.
const WATERV12_SEED = {
  rejected: { '300245': '301489', '301085': '301489', '300348': '301305', '300819': '301483' },
  who: { '244666513': 'M Walker', '824231248': 'R Singh', '613048257': 'A Jones' },
  state: { '244666513': 'complete', '824231248': 'complete', '613048257': 'open' }
}
function waterV12SeedWindow (req, state) {
  const d = waterV12Session(req)
  const cases = require(waterV12CasesPath).cases
  const idOf = function (seed) { const c = cases.filter(function (x) { return String(x.seed) === seed })[0]; return c ? c.id : null }
  if (state === 'closed' && !d.waterV12ClosedSeeded) {
    const now = new Date()
    d.waterV12ClosedSeeded = true
    Object.keys(WATERV12_SEED.rejected).forEach(function (seed) {
      const id = idOf(seed)
      if (!id || d.waterV12Removed[id]) return
      const sbi = cases.filter(function (c) { return c.id === id })[0].sbi
      const by = (d.waterV12Who || {})[sbi] || WATERV12_SEED.who[sbi] || WATERV12_USER
      const note = 'Duplicate of ' + idOf(WATERV12_SEED.rejected[seed]) + ' found while cleaning the list.'
      d.waterV12Removed[id] = { ts: now.getTime(), display: waterV12Stamp(now), iso: now.toISOString(), by: by, note: note, noteId: 'seed' + id }
      d.waterV12Notes[id] = [{ id: 'seed' + id, ts: now.getTime(), display: waterV12Stamp(now), iso: now.toISOString(), reason: 'Application rejected', note: note, by: by, kind: 'rejected' }].concat(d.waterV12Notes[id] || [])
    })
    d.waterV12Who = d.waterV12Who || {}
    Object.keys(WATERV12_SEED.who).forEach(function (sbi) { if (!d.waterV12Who[sbi]) d.waterV12Who[sbi] = WATERV12_SEED.who[sbi] })
    Object.keys(WATERV12_SEED.state).forEach(function (sbi) { if (!d.waterV12IssueState[sbi]) d.waterV12IssueState[sbi] = WATERV12_SEED.state[sbi] })
  } else if (state === 'open' && d.waterV12ClosedSeeded) {
    d.waterV12ClosedSeeded = false
    Object.keys(WATERV12_SEED.rejected).forEach(function (seed) {
      const id = idOf(seed)
      if (!id) return
      delete d.waterV12Removed[id]; delete d.waterV12Notes[id]
    })
    Object.keys(WATERV12_SEED.who).forEach(function (sbi) { delete (d.waterV12Who || {})[sbi] })
    Object.keys(WATERV12_SEED.state).forEach(function (sbi) {
      delete d.waterV12IssueState[sbi]
      // Contact notes on the issue's cases go with its state.
      cases.filter(function (c) { return c.sbi === sbi }).forEach(function (c) {
        if ((d.waterV12Notes || {})[c.id]) d.waterV12Notes[c.id] = d.waterV12Notes[c.id].filter(function (n) { return n.kind !== 'contacted' })
      })
    })
  }
}
function waterV12View (req) {
  const d = req.session && req.session.data
  if (d) delete d.waterV12Flash // opening the list means a removal banner has gone
  if (d && (req.query.window === 'open' || req.query.window === 'closed')) {
    d.waterV12Window = req.query.window
    req.res.locals.waterV12Scenario = req.query.window === 'closed' ? 'current' : 'early'
    waterV12SeedWindow(req, req.query.window)
  }
  const tab = WATERV12_TABS.indexOf(req.query.tab) === -1 ? 'dedupe' : req.query.tab
  const base = waterV12Ranked(req)
  let rows = base.rows.slice()
  if (tab === 'dedupe') rows = rows.filter(function (r) { return r.multi })
  // Withdrawn and rejected cases are not part of the modelled list; All cases still has every one.
  if (tab === 'ranking') rows = rows.filter(waterV12InModel)
  if (tab === 'all') rows.forEach(function (r) { r.business = base.answers.waterBusinessName(r) })
  const search = (req.query.searchWater !== undefined ? req.query.searchWater : '').toString()
  const term = search.trim().toLowerCase()
  if (term) rows = rows.filter(function (r) { return r.id.toLowerCase().indexOf(term) !== -1 || r.sbi.indexOf(term) !== -1 })
  // Default orders: ranking = the ranking itself, dedupe = grouped by SBI, all = by date, most recent first.
  const keys = WATERV12_SORT_KEYS[tab]
  const defaultSort = tab === 'ranking' ? 'rank' : (tab === 'dedupe' ? 'sbi' : 'date')
  const sort = keys.indexOf(req.query.sort) === -1 ? defaultSort : req.query.sort
  const dir = req.query.dir === 'desc' || (tab === 'all' && keys.indexOf(req.query.sort) === -1) ? 'desc' : 'asc'
  if (sort !== 'rank') {
    const f = dir === 'desc' ? -1 : 1
    const val = function (r) {
      if (sort === 'date') return r.dateVal
      if (sort === 'value') return r.originalValue
      if (sort === 'cumulative') return r.cumulative === null ? Infinity : r.cumulative
      if (sort === 'business') return String(r.business).toLowerCase()
      return r[sort]
    }
    rows.sort(function (a, b) {
      const av = val(a); const bv = val(b)
      const c = av < bv ? -1 : av > bv ? 1 : 0
      // within a group (e.g. one SBI) show the best score first
      return c * f || (b.score - a.score) || (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1)
    })
  }
  const flash = d && d.waterV12ListFlash
  if (d) delete d.waterV12ListFlash
  // The state of the application window: 'open' (inputs can change, the list cannot be progressed)
  // or 'closed' (the modelled list can be progressed). Set from the index links, then remembered.
  const windowState = (d && d.waterV12Window) || 'open'
  // SBIs where capping has occurred (the applications add up to more than the cap).
  const bySbi = {}
  base.rows.forEach(function (r) { if (r.live) (bySbi[r.sbi] = bySbi[r.sbi] || []).push(r) })
  const cappedSbis = []
  const capSeen = {}
  base.rows.forEach(function (r) {
    if (!r.capped || capSeen[r.sbi]) return
    capSeen[r.sbi] = true
    const rs = base.rows.filter(function (x) { return x.sbi === r.sbi && (x.live || x.status === 'Progressed') })
    cappedSbis.push({
      sbi: r.sbi, business: base.answers.waterBusinessName(r), count: rs.length,
      cappedCount: rs.filter(function (x) { return x.capped }).length,
      totalDisplay: wdGbp(rs.reduce(function (t, x) { return t + x.originalValue }, 0)),
      cappedTotalDisplay: wdGbp(rs.reduce(function (t, x) { return t + x.value }, 0))
    })
  })
  cappedSbis.sort(function (a, b) { return a.sbi < b.sbi ? -1 : 1 })
  // "Cleaning finished" is recorded once from Clean the list; the success banner shows once on Scoring and ranking.
  const cleaning = (d && d.waterV12CleaningFinished) || null
  const cleanFlash = !!(d && d.waterV12CleanFlash)
  if (d && tab === 'ranking') delete d.waterV12CleanFlash
  // Readiness summary inputs: scores of applications still awaiting a decision, and SBIs with more than one of them.
  const liveScores = base.rows.filter(function (r) { return r.status === 'Application received' }).map(function (r) { return r.score })
  const multiSbis = []
  Object.keys(bySbi).forEach(function (sbi) { if (bySbi[sbi].length > 1) multiSbis.push(bySbi[sbi].map(function (r) { return r.score })) })
  // SBIs with more than one application, for the "Review a single SBI" autocomplete on Clean the list.
  const sbiOptions = []
  const seenOpt = {}
  base.rows.forEach(function (r) {
    if (!r.multi || seenOpt[r.sbi]) return
    seenOpt[r.sbi] = true
    sbiOptions.push({ sbi: r.sbi, business: base.answers.waterBusinessName(r) })
  })
  sbiOptions.sort(function (x, y) { return x.sbi < y.sbi ? -1 : 1 })
  // Every SBI on the list, for the search autocomplete on Model the list.
  const allSbiOptions = []
  const seenAll = {}
  base.rows.filter(waterV12InModel).forEach(function (r) {
    if (seenAll[r.sbi]) return
    seenAll[r.sbi] = true
    allSbiOptions.push({ sbi: r.sbi, business: base.answers.waterBusinessName(r) })
  })
  allSbiOptions.sort(function (x, y) { return x.sbi < y.sbi ? -1 : 1 })
  // All cases search suggestions: every Case ID, then every SBI once.
  const caseOptions = tab !== 'all' ? [] : base.rows.map(function (r) { return { value: r.id, business: base.answers.waterBusinessName(r) } })
    .concat(base.rows.filter(function (r, n) { return base.rows.findIndex(function (x) { return x.sbi === r.sbi }) === n }).map(function (r) { return { value: r.sbi, business: base.answers.waterBusinessName(r) } }))
  const issues = waterV12Issues(req, base)
  const issuesDone = issues.filter(function (j) { return j.state === 'done' }).length
  return { caseOptions: caseOptions, issues: issues, issuesDone: issuesDone, sbiOptions: sbiOptions, cleaning: cleaning, cleanFlash: cleanFlash, liveScores: liveScores, multiSbis: multiSbis, openIssues: issues.length - issuesDone, allSbiOptions: allSbiOptions, cappedSbis: cappedSbis, windowState: windowState, cap: WATERV12_SBI_CAP, capDisplay: wdGbp(WATERV12_SBI_CAP), tab: tab, rows: rows, total: rows.length, sort: sort, dir: dir, search: search, tiers: base.tiers, defaultBudget: WATERV12_DEFAULT_BUDGET, flash: flash || null }
}
// An issue: the applications on one SBI. A Completed issue is read only, with Re-open checks.
function waterV12IssueRows (base, sbi) {
  return base.rows.filter(function (r) { return r.sbi === sbi && r.multi }).sort(function (a, b) { return (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1) })
}
// Who owns an issue: one of four caseworkers, or blank. Set from the Assign screen.
const WATERV12_WHO = ['A Jones', 'M Walker', 'R Singh', 'T Okafor']
// Assign screen (same pattern as Grasslands): tick issues on Clean the list, choose Assign, pick a caseworker.
function waterV12SelectedSbis (req) {
  const v = req.query.sbi
  return (Array.isArray(v) ? v : (v ? [v] : [])).map(String).filter(function (x) { return /^[0-9]+$/.test(x) })
}
router.get('/WaterManagementV12/issue-assign', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const ids = waterV12SelectedSbis(req)
  const picked = waterV12Issues(req, waterV12Ranked(req)).filter(function (j) { return ids.indexOf(j.sbi) !== -1 })
  const selected = picked.map(function (j) {
    return Object.assign({}, j, { removeIds: picked.filter(function (o) { return o.sbi !== j.sbi }).map(function (o) { return o.sbi }) })
  })
  res.render('WaterManagementV12/assign', { openIssues: waterV12Issues(req, waterV12Ranked(req)).filter(function (j) { return j.state !== 'done' }).length, selected: selected, caseworkers: WATERV12_WHO, anyAssigned: selected.some(function (j) { return j.who }) })
})
router.get('/WaterManagementV12/issue-assign-confirm', function (req, res) {
  const d = req.session.data
  d.waterV12Who = d.waterV12Who || {}
  const who = String(req.query.assignee || '')
  if (WATERV12_WHO.indexOf(who) !== -1) {
    waterV12SelectedSbis(req).forEach(function (sbi) { d.waterV12Who[sbi] = who })
  }
  req.session.save(function () { res.redirect('/WaterManagementV12/caselist?tab=dedupe') })
})
// Compare every application on one SBI side by side (opens in a new tab from the issue).
router.get('/WaterManagementV12/compare', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterV12Ranked(req)
  const rows = waterV12IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementV12/caselist?tab=dedupe')
  const compare = require('./data/water-compare.js').buildCompare(rows, require(waterV12AnswersPath).waterApplication)
  res.render('WaterManagementV12/compare', { sbi: sbi, business: base.answers.waterBusinessName(rows[0]), compare: compare })
})
// Download the same comparison as a CSV: one row per question, one column per application.
router.get('/WaterManagementV12/compare.csv', function (req, res) {
  const sbi = String(req.query.sbi || '')
  const base = waterV12Ranked(req)
  const rows = waterV12IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementV12/caselist?tab=dedupe')
  const compare = require('./data/water-compare.js').buildCompare(rows, require(waterV12AnswersPath).waterApplication)
  const clean = function (v) {
    if (v === null || v === undefined) return 'Not asked'
    return String(v).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&middot;/g, '-').replace(/&nbsp;/g, ' ').replace(/&pound;/g, '£').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').trim()
  }
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Section', 'Question'].concat(compare.cases.map(function (c) { return 'Case ' + c.id })).map(q).join(',')]
  compare.sections.forEach(function (sec) {
    sec.rows.forEach(function (r) { lines.push([sec.title, r.label].concat(r.values.map(clean)).map(q).join(',')) })
  })
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="compare-sbi-' + sbi + '.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.get('/WaterManagementV12/issue', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterV12Ranked(req)
  const rows = waterV12IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementV12/caselist?tab=dedupe')
  const d = waterV12Session(req)
  // What each application is asking to build, from its application data (shown in the issue table).
  const waterApp = require(waterV12AnswersPath).waterApplication
  rows.forEach(function (r) {
    const app = waterApp(r)
    const resType = app.items.chosen.filter(function (x) { return /reservoir/i.test(x) })[0]
    r.reservoir = app.items.reservoir ? (resType || 'Reservoir') + ', ' + app.items.reservoir : ''
    r.tank = app.items.tank || ''
    r.pipework = app.items.main || ''
    r.sources = (app.waterSources || []).join(', ')
    r.loc = app.loc
  })
  // Capping issue: the open applications on this SBI (not withdrawn or rejected) add up to more than the £300K cap
  const openTotal = rows.filter(function (r) { return !/^(Withdrawn|Rejected)/.test(r.status) }).reduce(function (n, r) { return n + r.originalValue }, 0)
  res.render('WaterManagementV12/issue', { view: { tiers: base.tiers, defaultBudget: WATERV12_DEFAULT_BUDGET }, openIssues: waterV12Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, capping: openTotal > WATERV12_SBI_CAP, openTotalDisplay: wdGbp(openTotal), capDisplay: wdGbp(WATERV12_SBI_CAP), sbi: sbi, business: base.answers.waterBusinessName(rows[0]), started: d.waterV12IssueState[sbi] === 'open', rows: rows, complete: d.waterV12IssueState[sbi] === 'complete', contacted: d.waterV12IssueState[sbi] === 'contacted', who: (d.waterV12Who || {})[sbi] || '' })
})
// Set to In progress: Not started -> In progress. Only then are Contact customer and Completed offered.
router.post('/WaterManagementV12/issue-start', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterV12Session(req)
  if (waterV12IssueRows(waterV12Ranked(req), sbi).length && !d.waterV12IssueState[sbi]) d.waterV12IssueState[sbi] = 'open'
  req.session.save(function () { res.redirect('/WaterManagementV12/issue?sbi=' + encodeURIComponent(sbi)) })
})
// Contact customer: the caseworker has already written to the customer in the CRM. A page asks for the CRM ID
// (mandatory) and a note (optional). Confirm moves the issue to Contacted customer and adds them as a case note to
// every case on the SBI. The note itself is not shown on the issue screens.
function waterV12RenderContact (req, res, sbi, extra) {
  const base = waterV12Ranked(req)
  const rows = waterV12IssueRows(base, sbi)
  res.render('WaterManagementV12/issue-contact', Object.assign({ openIssues: waterV12Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, sbi: sbi, business: base.answers.waterBusinessName(rows[0]), count: rows.length, crmId: '', contactNote: '', error: '' }, extra || {}))
}
router.get('/WaterManagementV12/issue-contact', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const d = waterV12Session(req)
  if (!waterV12IssueRows(waterV12Ranked(req), sbi).length) return res.redirect('/WaterManagementV12/caselist?tab=dedupe')
  if (d.waterV12IssueState[sbi] !== 'open') return res.redirect('/WaterManagementV12/issue?sbi=' + encodeURIComponent(sbi))
  waterV12RenderContact(req, res, sbi)
})
router.post('/WaterManagementV12/issue-contact', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterV12Session(req)
  const rows = waterV12IssueRows(waterV12Ranked(req), sbi)
  const back = '/WaterManagementV12/issue?sbi=' + encodeURIComponent(sbi)
  if (!rows.length || d.waterV12IssueState[sbi] !== 'open') return res.redirect(back)
  const crmId = String(req.body.crmId || '').trim().slice(0, 40)
  const contactNote = String(req.body.contactNote || '').replace(/\r\n/g, '\n').trim()
  if (!crmId) return waterV12RenderContact(req, res, sbi, { contactNote: contactNote, error: 'Enter the CRM ID' })
  const now = new Date()
  const rec = { id: String(now.getTime()), ts: now.getTime(), display: waterV12Stamp(now), iso: now.toISOString(), reason: 'Customer contacted', note: 'CRM ID: ' + crmId + (contactNote ? '\n\n' + contactNote : ''), by: waterV12Author(d, sbi), kind: 'contacted' }
  rows.forEach(function (row) { d.waterV12Notes[row.id] = [Object.assign({}, rec)].concat(d.waterV12Notes[row.id] || []) })
  d.waterV12IssueState[sbi] = 'contacted'
  req.session.save(function () { res.redirect(back) })
})
// Completed: always asks first, whatever state the issue is in.
router.get('/WaterManagementV12/issue-complete', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterV12Ranked(req)
  const rows = waterV12IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementV12/caselist?tab=dedupe')
  const d = waterV12Session(req)
  if (d.waterV12IssueState[sbi] === 'complete') return res.redirect('/WaterManagementV12/issue?sbi=' + sbi)
  res.render('WaterManagementV12/issue-complete', { openIssues: waterV12Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, sbi: sbi, business: base.answers.waterBusinessName(rows[0]) })
})
router.post('/WaterManagementV12/issue-complete', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterV12Session(req)
  if (waterV12IssueRows(waterV12Ranked(req), sbi).length) d.waterV12IssueState[sbi] = 'complete'
  req.session.save(function () { res.redirect('/WaterManagementV12/caselist?tab=dedupe') })
})
// Re-open checks: back to In progress, no confirmation.
router.post('/WaterManagementV12/issue-reopen', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterV12Session(req)
  if (d.waterV12IssueState[sbi] === 'complete') d.waterV12IssueState[sbi] = 'open'
  req.session.save(function () { res.redirect('/WaterManagementV12/issue?sbi=' + encodeURIComponent(sbi)) })
})
// Start page for the Water grant: budget stats and bar, the number of cleaning issues, a link to the tabbed page.
router.get('/WaterManagementV12/start', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const view = waterV12View(req)
  const counts = { new: 0, started: 0, contacted: 0, done: 0 }
  view.issues.forEach(function (j) { counts[j.state] = (counts[j.state] || 0) + 1 })
  res.render('WaterManagementV12/start', { view: view, counts: counts })
})
router.get('/WaterManagementV12/caselist', function (req, res) {
  res.set('Cache-Control', 'no-store')
  res.render('WaterManagementV12/caselist', { view: waterV12View(req) })
})

// Progress list: moves every application currently within the budget (the budget the
// caseworker has set on the page) to Progressed. Confirmation page first.
// Download the modelled list as a CSV: every case in ranking order with the budget line the page is
// showing (budget, attrition and pass score come from the page, as they do for Progress list).
router.get('/WaterManagementV12/ranking.csv', function (req, res) {
  const base = waterV12Ranked(req)
  const plan = waterV12WithinBudget(base, waterV12BudgetParam(req.query.budget), waterV12AttritionParam(req.query.attrition), waterV12PassParam(req.query.pass))
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Rank', 'Case ID', 'SBI', 'Score (%)', 'Grant value', 'Capped value', 'Cumulative value', 'Date', 'Status', 'Within the budget line'].map(q).join(',')]
  base.rows.filter(waterV12InModel).forEach(function (r) {
    const inLine = r.live && plan.minScore !== null && r.score >= plan.minScore
    lines.push([r.rank, r.id, r.sbi, r.score, r.originalValue, r.capped ? r.value : '', r.cumulative === null ? '' : r.cumulative, r.date, r.status, r.live ? (inLine ? 'Yes' : 'No') : ''].map(q).join(','))
  })
  lines.push('')
  lines.push([q('Total budget'), q(plan.budget), q('Allocated'), q(plan.allocated), q('Minimum score'), q(plan.minScore === null ? '' : plan.minScore)].join(','))
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="scoring-and-ranking.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.get('/WaterManagementV12/progress-list', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const plan = waterV12WithinBudget(waterV12Ranked(req), waterV12BudgetParam(req.query.budget), waterV12AttritionParam(req.query.attrition), waterV12PassParam(req.query.pass))
  const issues = waterV12Issues(req, waterV12Ranked(req))
  const open = issues.filter(function (j) { return j.state !== 'done' })
  res.render('WaterManagementV12/progress-list', { openIssues: open.length, totalIssues: issues.length, plan: plan, budgetDisplay: wdGbp(plan.budget), allocatedDisplay: wdGbp(plan.allocated), unspentDisplay: wdGbp(Math.abs(plan.unspent)) })
})
// CSV of the applications the confirmation page is about to progress (same budget, attrition, pass and minimum score).
router.get('/WaterManagementV12/progress-list.csv', function (req, res) {
  const base = waterV12Ranked(req)
  const plan = waterV12WithinBudget(base, waterV12BudgetParam(req.query.budget), waterV12AttritionParam(req.query.attrition), waterV12PassParam(req.query.pass))
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Rank', 'Case ID', 'SBI', 'Business', 'Score (%)', 'Value (GBP)', 'Capped value (GBP)', 'Cumulative value (GBP)', 'Date', 'Reservoir', 'Water storage tank', 'Distribution main', 'Total item cost (GBP)', 'Items'].join(',')]
  plan.toProgress.forEach(function (r) {
    const it = base.answers.waterApplication(r).items
    lines.push([r.rank, r.id, r.sbi, q(base.answers.waterBusinessName(r)), r.score, r.originalValue, r.capped ? r.value : '', r.cumulative, q(r.date), q(it.reservoir || ''), q(it.tank || ''), q(it.main || ''), it.rawTotal, q((it.lines || []).join(';\n'))].join(','))
  })
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="applications-to-progress.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.post('/WaterManagementV12/progress-list', function (req, res) {
  const plan = waterV12WithinBudget(waterV12Ranked(req), waterV12BudgetParam(req.body.budget), waterV12AttritionParam(req.body.attrition), waterV12PassParam(req.body.pass))
  const d = waterV12Session(req)
  d.waterV12Progressed = d.waterV12Progressed || {}
  const now = new Date()
  plan.toProgress.forEach(function (r) {
    d.waterV12Progressed[r.id] = { ts: now.getTime(), display: waterV12Stamp(now), iso: now.toISOString(), by: waterV12Author(d, r.sbi), budget: plan.budget, attrition: plan.attrition }
  })
  d.waterV12ListFlash = { count: plan.toProgress.length, budget: wdGbp(plan.budget), attrition: plan.attrition, minScore: plan.minScore }
  // Save before redirecting (the kit writes session files after the redirect goes out).
  req.session.save(function () { res.redirect('/WaterManagementV12/caselist?tab=ranking') })
})

// Application page for a case on the list (one accordion section per application
// question). All the made-up answers and scores come from
// data/water-management-answers.js, which also drives the caselist Score column.
const waterV12AnswersPath = path.join(__dirname, 'data', 'water-management-v12-answers.js')
// Old standalone application URL: every application is a case now, so open its tab.
router.get('/WaterManagementV12/application', function (req, res) {
  res.redirect('/WaterManagementV12/case/application?id=' + encodeURIComponent(req.query.id || ''))
})

// ============================================================
// Water management CASES (every one of the 200 applications).
// A case has Tasks / Application / Timeline / Notes, in the Grasslands order.
//   Tasks: a task list with ONE task, "Check for duplication" (decision: No duplicate ->
//   status Complete, Duplicate -> red Duplicate tag), then an Outcome with three options -
//   Remove application, Withdraw application, Progress application. An outcome does not
//   need the task to be done first (it can be done offline). Picking one reveals its
//   mandatory note on this Tasks screen; Continue opens a confirmation page showing the
//   note, and Confirm records it. An outcome is final: the case reloads as "Case removed / withdrawn /
//   progressed" with a success banner (shown once).
// Kept in the session:
//   data.waterV12Dup[id]       = { decision: 'duplicate' | 'no-duplicate', ts, display, iso, by }
//   data.waterV12Removed[id]   = outcome record  -> status Rejected
//   data.waterV12Rejected[id]  = outcome record  -> status Rejected as duplicate
//   data.waterV12WithdrawnDup[id] -> Withdrawn as duplicate;  data.waterV12Returned[id] -> Returned to customer
//   data.waterV12Withdrawn[id] = outcome record  -> status Withdrawn
//   data.waterV12Progressed[id]= outcome record (or a bulk record from Progress list, no note)
//   data.waterV12Notes[id]     = [ { id, ts, display, iso, reason, note, by, kind } ]  newest first
// outcome record = { ts, display, iso, by, note, noteId }
// ============================================================
const WATERV12_USER = 'A Jones'
const WATERV12_OUTCOMES = {
  withdraw: {
    store: 'waterV12Withdrawn', kind: 'withdrawn', menu: 'Withdraw application', menuHint: 'The applicant has withdrawn it. Takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to withdraw this application?',
    bullets: ['mark it as withdrawn', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for withdrawing this application.',
    button: 'Confirm withdrawal', error: 'Enter a note explaining why this application is being withdrawn',
    reason: 'Application withdrawn', title: 'Case withdrawn', done: 'withdrawn',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Withdrawn'
  },
  withdrawdup: {
    store: 'waterV12WithdrawnDup', kind: 'withdrawn-duplicate', menu: 'Withdraw as duplicate', menuHint: 'The applicant has withdrawn it because it is a duplicate. Takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to withdraw this application as a duplicate?',
    bullets: ['mark it as withdrawn as a duplicate', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for withdrawing this application as a duplicate.',
    button: 'Confirm withdrawal', error: 'Enter a note explaining why this application is being withdrawn as a duplicate',
    reason: 'Application withdrawn as a duplicate', title: 'Case withdrawn as a duplicate', done: 'withdrawn as a duplicate',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Withdrawn'
  },
  reject: {
    store: 'waterV12Removed', kind: 'rejected', menu: 'Reject application', menuHint: 'Rejects it, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to reject this application?',
    bullets: ['reject the application', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for rejecting this application.',
    button: 'Confirm rejection', error: 'Enter a note explaining why you are rejecting this application',
    reason: 'Application rejected', title: 'Case rejected', done: 'rejected',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Rejected'
  },
  rejectdup: {
    store: 'waterV12Rejected', kind: 'rejected-duplicate', menu: 'Reject as duplicate', menuHint: 'Rejects it as a duplicate, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to reject this application as a duplicate?',
    bullets: ['reject it as a duplicate', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for rejecting this application as a duplicate.',
    button: 'Confirm rejection', error: 'Enter a note explaining why you are rejecting this application as a duplicate',
    reason: 'Application rejected as a duplicate', title: 'Case rejected as a duplicate', done: 'rejected as a duplicate',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Rejected'
  },
  return: {
    store: 'waterV12Returned', kind: 'returned', menu: 'Return to customer', menuHint: 'Sends it back to the customer, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to return this application to the customer?',
    bullets: ['return the application to the customer', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for returning this application to the customer.',
    button: 'Confirm return', error: 'Enter a note explaining why you are returning this application to the customer',
    reason: 'Application returned to customer', title: 'Case returned to customer', done: 'returned to the customer',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Returned'
  },
  // Not a decision a caseworker can make: only used to describe a case moved on by the bulk Progress list.
  progress: { store: 'waterV12Progressed', kind: 'progressed', title: 'Case progressed', done: 'progressed', after: 'It has moved to the next stage.', summary: 'Progressed' }
}
// The decisions offered on a case, in the order shown.
const WATERV12_MENU = ['withdraw', 'reject', 'return']
// Who a note or decision is recorded against: the person the SBI's issue is assigned to, otherwise the signed-in user.
function waterV12Author (d, sbi) {
  return (d.waterV12Who || {})[sbi] || WATERV12_USER
}
function waterV12Stamp (d) {
  const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  let h = d.getHours()
  const ap = h >= 12 ? 'pm' : 'am'
  h = h % 12 || 12
  return d.getDate() + ' ' + m[d.getMonth()] + ' ' + d.getFullYear() + ' at ' + h + ':' + String(d.getMinutes()).padStart(2, '0') + ap
}
function waterV12Session (req) {
  const d = req.session.data
  d.waterV12Rejected = d.waterV12Rejected || {}
  d.waterV12Capped = d.waterV12Capped || {}
  d.waterV12IssueState = d.waterV12IssueState || {}
  d.waterV12Removed = d.waterV12Removed || {}
  d.waterV12WithdrawnDup = d.waterV12WithdrawnDup || {}
  d.waterV12Returned = d.waterV12Returned || {}
  d.waterV12Withdrawn = d.waterV12Withdrawn || {}
  d.waterV12Progressed = d.waterV12Progressed || {}
  d.waterV12Notes = d.waterV12Notes || {}
  return d
}
// Context for a case page (any of the 200 applications), or null for an unknown ID.
function waterV12CaseCtx (req, id) {
  delete require.cache[require.resolve(waterV12CasesPath)]
  delete require.cache[require.resolve(waterV12AnswersPath)]
  const answers = require(waterV12AnswersPath)
  const cases = waterV12ScenarioCases(req)
  const c = cases.find(function (x) { return x.id === id })
  if (!c) return null
  const d = waterV12Session(req)
  const maps = waterV12Maps(req)
  const windowClosed = d.waterV12Window === 'closed'
  const others = cases.filter(function (x) { return x.sbi === c.sbi && (!x.closedOnly || windowClosed) }).map(function (x) {
    const st = waterV12StatusOf(x, maps)
    // likely: the same score and grant value as this case (from the data, so it does not
    // change when a case is removed and shows as 0%)
    return { id: x.id, isThis: x.id === id, status: st, tag: WATERV12_STATUS_TAG[st] }
  })
  const caseStatus = waterV12StatusOf(c, maps)
  // The one outcome record this case has, if any (a bulk Progress list record has no note).
  let outcome = null
  const typeOf = { 'Rejected as duplicate': 'rejectdup', 'Rejected': 'reject', 'Returned to customer': 'return', 'Withdrawn as duplicate': 'withdrawdup', 'Progressed': 'progress' }
  if (typeOf[caseStatus]) outcome = Object.assign({ type: typeOf[caseStatus] }, d[WATERV12_OUTCOMES[typeOf[caseStatus]].store][id])
  else if (caseStatus === 'Withdrawn' && d.waterV12Withdrawn[id]) outcome = Object.assign({ type: 'withdraw' }, d.waterV12Withdrawn[id])
  if (outcome && outcome.budget) outcome.budgetDisplay = wdGbp(outcome.budget)
  return {
    c: c, profile: answers.waterProfileFor(c), others: others, caseStatus: caseStatus,
    final: caseStatus !== 'Application received', outcome: outcome,
    seededWithdrawn: caseStatus === 'Withdrawn' && !d.waterV12Withdrawn[id],
    notes: d.waterV12Notes[id] || []
  }
}
function waterV12CaseOr (req, res, id) {
  res.set('Cache-Control', 'no-store')
  const ctx = waterV12CaseCtx(req, id)
  if (!ctx) res.redirect('/WaterManagementV12/caselist')
  return ctx
}
function waterV12GoTasks (res, id, extra) { res.redirect('/WaterManagementV12/case/tasks?id=' + id + (extra || '')) }

router.get('/WaterManagementV12/case/tasks', function (req, res) {
  const ctx = waterV12CaseOr(req, res, req.query.id)
  if (!ctx) return
  waterV12RenderTasks(req, res, ctx)
})
function waterV12RenderTasks (req, res, ctx, extra) {
  const d = waterV12Session(req)
  // The success banner belongs to the redirect straight after an outcome: show it once,
  // then clear the flag (and the page is no-store so Back never replays it).
  ctx.justDone = d.waterV12Flash === ctx.c.id
  delete d.waterV12Flash
  ctx.outcomeError = req.query.error === 'outcome'
  ctx.outcomes = WATERV12_OUTCOMES
  ctx.menu = WATERV12_MENU
  ctx.formType = ''      // the outcome picked when the form is shown again with an error
  ctx.formNotes = {}     // the notes typed so far, by outcome
  ctx.noteError = ''     // the outcome whose note is missing
  Object.assign(ctx, extra || {})
  res.render('WaterManagementV12/case/tasks', ctx)
}

// ----- the three outcomes -----
// 1. On Tasks the caseworker picks an outcome; each option reveals its note field (the
//    note is mandatory). 2. A confirmation page shows what will happen and the note.
//    3. Confirm records it. The chosen outcome + note wait in data.waterV12Pending[id].
router.post('/WaterManagementV12/case/outcome-choose', function (req, res) {
  const ctx = waterV12CaseOr(req, res, req.body.id)
  if (!ctx) return
  if (ctx.final) return waterV12GoTasks(res, ctx.c.id)
  const notes = {}
  WATERV12_MENU.forEach(function (k) { notes[k] = req.body['note-' + k] || '' })
  const type = req.body.type
  if (WATERV12_MENU.indexOf(type) === -1) return waterV12RenderTasks(req, res, ctx, { outcomeError: true, formNotes: notes })
  const text = String(notes[type]).trim()
  if (!text) return waterV12RenderTasks(req, res, ctx, { formType: type, formNotes: notes, noteError: type })
  const d = waterV12Session(req)
  d.waterV12Pending = d.waterV12Pending || {}
  d.waterV12Pending[ctx.c.id] = { type: type, note: text }
  req.session.save(function () { res.redirect('/WaterManagementV12/case/outcome?id=' + ctx.c.id) })
})
router.get('/WaterManagementV12/case/outcome', function (req, res) {
  const ctx = waterV12CaseOr(req, res, req.query.id)
  if (!ctx) return
  const pending = (waterV12Session(req).waterV12Pending || {})[ctx.c.id]
  if (ctx.final || !pending) return waterV12GoTasks(res, ctx.c.id)
  ctx.type = pending.type
  ctx.o = WATERV12_OUTCOMES[pending.type]
  ctx.note = pending.note
  res.render('WaterManagementV12/case/outcome', ctx)
})
router.post('/WaterManagementV12/case/outcome', function (req, res) {
  const ctx = waterV12CaseOr(req, res, req.body.id)
  if (!ctx) return
  const d = waterV12Session(req)
  const pending = (d.waterV12Pending || {})[ctx.c.id]
  if (ctx.final || !pending) return waterV12GoTasks(res, ctx.c.id)
  const o = WATERV12_OUTCOMES[pending.type]
  const now = new Date()
  const noteId = String(now.getTime())
  const rec = { ts: now.getTime(), display: waterV12Stamp(now), iso: now.toISOString(), by: waterV12Author(d, ctx.c.sbi), note: pending.note, noteId: noteId }
  d[o.store][ctx.c.id] = rec
  d.waterV12Notes[ctx.c.id] = [{ id: noteId, ts: rec.ts, display: rec.display, iso: rec.iso, reason: o.reason, note: pending.note, by: waterV12Author(d, ctx.c.sbi), kind: o.kind }].concat(d.waterV12Notes[ctx.c.id] || [])
  delete d.waterV12Pending[ctx.c.id]
  d.waterV12Flash = ctx.c.id
  // The kit keeps sessions in files and writes them AFTER the redirect headers have
  // gone out, so the next request could arrive before the outcome is stored. Save
  // first, then redirect.
  req.session.save(function () { waterV12GoTasks(res, ctx.c.id) })
})
router.get('/WaterManagementV12/case/remove', function (req, res) {
  waterV12GoTasks(res, encodeURIComponent(req.query.id || ''))
})


// ----- the other tabs -----
router.get('/WaterManagementV12/case/application', function (req, res) {
  const ctx = waterV12CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementV12/case/application', Object.assign(ctx, require(waterV12AnswersPath).waterApplication(ctx.c)))
})
router.get('/WaterManagementV12/case/timeline', function (req, res) {
  const ctx = waterV12CaseOr(req, res, req.query.id)
  if (!ctx) return
  const c = ctx.c
  // Application received: the case's date at a made-up working-hours time.
  const h = ((c.seed * 2654435761) >>> 0) >>> 9
  const recv = new Date(grassDateVal(c.date))
  recv.setHours(8 + h % 9, (h >>> 4) % 60)
  const titles = { capped: 'Capped value set', 'rejected-duplicate': 'Application rejected as a duplicate', rejected: 'Application rejected', 'withdrawn-duplicate': 'Application withdrawn as a duplicate', returned: 'Application returned to customer', withdrawn: 'Application withdrawn', progressed: 'Application progressed', note: 'Note added', contacted: 'Customer contacted' }
  const events = ctx.notes.map(function (n) {
    return { title: titles[n.kind] || 'Note added', by: n.by, ts: n.ts, display: n.display, iso: n.iso, noteId: n.id }
  })
  // Progressed in bulk by Progress list (no note).
  if (ctx.outcome && ctx.outcome.type === 'progress' && !ctx.outcome.noteId) {
    events.push({ title: 'Application progressed', by: ctx.outcome.by, ts: ctx.outcome.ts, display: ctx.outcome.display, iso: ctx.outcome.iso })
  }
  if (ctx.seededWithdrawn) {
    // Withdrawn by the applicant a few days after it was received (made up from the ID).
    const w = new Date(recv.getTime() + (3 + (h >>> 3) % 20) * 86400000)
    w.setHours(9 + (h >>> 7) % 8, (h >>> 11) % 60)
    events.push({ title: 'Application withdrawn', by: 'the applicant', ts: w.getTime(), display: waterV12Stamp(w), iso: w.toISOString() })
  }
  events.push({ title: 'Application received', by: 'the applicant', ts: recv.getTime(), display: waterV12Stamp(recv), iso: recv.toISOString() })
  events.sort(function (a, b) { return b.ts - a.ts })
  ctx.events = events
  res.render('WaterManagementV12/case/timeline', ctx)
})
router.get('/WaterManagementV12/case/notes', function (req, res) {
  const ctx = waterV12CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementV12/case/notes', ctx)
})
router.get('/WaterManagementV12/case/add-note', function (req, res) {
  const ctx = waterV12CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementV12/case/add-note', ctx)
})
router.post('/WaterManagementV12/case/add-note', function (req, res) {
  const ctx = waterV12CaseOr(req, res, req.body.id)
  if (!ctx) return
  const text = String(req.body.noteText || '').trim()
  if (!text) {
    ctx.error = 'Enter a note'
    return res.render('WaterManagementV12/case/add-note', ctx)
  }
  const d = waterV12Session(req)
  const now = new Date()
  d.waterV12Notes[ctx.c.id] = [{ id: String(now.getTime()), ts: now.getTime(), display: waterV12Stamp(now), iso: now.toISOString(), reason: 'Note added', note: text, by: waterV12Author(d, ctx.c.sbi), kind: 'note' }].concat(d.waterV12Notes[ctx.c.id] || [])
  req.session.save(function () { res.redirect('/WaterManagementV12/case/notes?id=' + ctx.c.id) })
})

// ===== Water management Modelling 0.5 (the 1.0 reference plus the score line on Model the list; own routes, views, data and session keys) =====
// ============================================================
// Water management — caselist (200 cases, no paging, no assignment, three tabs).
// Search on Case ID or SBI. Cases are ranked by score (highest first, earliest
// application wins a tie); Cumulative value is the running total of Grant value down
// that ranking, so it stays fixed to each case when the table is re-sorted or
// searched. Data: data/water-management-cases.js.
// ============================================================
const waterM05CasesPath = path.join(__dirname, 'data', 'water-management-m05-cases.js')
// Three tabs over the same 200 cases (?tab=):
//   dedupe  (default) - applications on an SBI that has more than one case, grouped by
//                       SBI, no cumulative value; these open as cases (duplicate check)
//   ranking           - ranked by score with Cumulative value, the budget line and the
//                       Progress list button
//   all               - full case list, Grasslands columns (no assignment, so no Select
//                       or Assignee): ID, Business, SBI, Submitted, Value (£K), Stage, Status
// Statuses: Application received; the five decisions a caseworker can make (Withdrawn, Withdrawn as
// duplicate, Rejected, Rejected as duplicate, Returned to customer); Withdrawn can also come from the data
// file; Progressed (session, only via the bulk Progress list: it is no longer a case decision).
// The budgeting panel above the tabs is client-side (see the template).
const WATERM05_TABS = ['dedupe', 'ranking', 'all']
const WATERM05_SORT_KEYS = {
  dedupe: ['id', 'sbi', 'score', 'value', 'date', 'status'],
  ranking: ['id', 'sbi', 'score', 'value', 'cumulative', 'date'],
  all: ['id', 'business', 'sbi', 'date', 'value', 'stage', 'status']
}
const WATERM05_STATUS_TAG = { 'Application received': 'grey', 'Progressed': 'green', 'Withdrawn': 'orange', 'Withdrawn as duplicate': 'orange', 'Rejected': 'red', 'Rejected as duplicate': 'red', 'Returned to customer': 'blue' }
// Ranking order: Application received first (the only ones that count towards the cumulative value
// and can be promoted), then the rest by status, each group by score. Scores are never changed by an outcome.
const WATERM05_STATUS_ORDER = ['Application received', 'Progressed', 'Returned to customer', 'Rejected as duplicate', 'Rejected', 'Withdrawn as duplicate', 'Withdrawn']
// Cap on the total grant value claimable by one SBI across all its applications.
const WATERM05_SBI_CAP = 300000
const WATERM05_DEFAULT_BUDGET = 5000000

// The application window. Open (the start): only the 45 applications marked early: true in the data file. Closed (the
// footer link): every application, including the late one. Case and issue states carry over from open to closed; the
// one exception is in waterM05CloseWindow. res.locals.waterM05Scenario ('early' / 'current') tells the templates which
// data is showing (footer text and the saved modelling settings).
function waterM05WindowClosed (req) {
  return !!(req.session && req.session.data && req.session.data.waterM05Window === 'closed')
}
function waterM05ScenarioCases (req) {
  const cases = require(waterM05CasesPath).cases
  return waterM05WindowClosed(req) ? cases : cases.filter(function (c) { return c.early })
}
// Closing the window brings in new applications. A Resolved issue that gets a new one goes back to In progress with
// the same assignee. Everything else (including the notes on the earlier cases) stays as it was.
function waterM05CloseWindow (req) {
  if (waterM05WindowClosed(req)) return
  const d = waterM05Session(req)
  const added = require(waterM05CasesPath).cases.filter(function (c) { return !c.early })
  added.forEach(function (c) {
    if (d.waterM05IssueState[c.sbi] === 'complete') d.waterM05IssueState[c.sbi] = 'open'
  })
  d.waterM05Window = 'closed'
}
router.use('/WaterManagementM05', function (req, res, next) {
  res.locals.waterM05Scenario = waterM05WindowClosed(req) ? 'current' : 'early'
  next()
})
router.get('/WaterManagementM05/window-closed', function (req, res) {
  waterM05CloseWindow(req)
  // Stay on the start page or a list tab.
  const from = String(req.get('referer') || '')
  const to = /\/WaterManagementM05\/start/.test(from) ? 'start' : 'caselist?tab=' + (/tab=all/.test(from) ? 'all' : (/tab=ranking/.test(from) ? 'ranking' : 'dedupe'))
  req.session.save(function () { res.redirect('/WaterManagementM05/' + to) })
})
function waterM05Maps (req) {
  const d = (req.session && req.session.data) || {}
  return { rejectedDup: d.waterM05Rejected || {}, rejected: d.waterM05Removed || {}, withdrawnDup: d.waterM05WithdrawnDup || {}, withdrawn: d.waterM05Withdrawn || {}, returned: d.waterM05Returned || {}, progressed: d.waterM05Progressed || {} }
}
function waterM05StatusOf (c, maps) {
  if (maps.rejectedDup[c.id]) return 'Rejected as duplicate'
  if (maps.rejected[c.id]) return 'Rejected'
  if (maps.returned[c.id]) return 'Returned to customer'
  if (maps.withdrawnDup[c.id]) return 'Withdrawn as duplicate'
  if (c.status === 'Withdrawn' || maps.withdrawn[c.id]) return 'Withdrawn'
  if (maps.progressed[c.id]) return 'Progressed'
  return 'Application received'
}
// Whether a ranked row belongs on Model the list: anything not withdrawn or rejected.
function waterM05InModel (r) {
  return !/^(Withdrawn|Rejected)/.test(r.status)
}
// Every case, ranked: live applications (not rejected, withdrawn or returned) first by score
// (highest first, earliest date breaks a tie), then the ones out of the running.
// Cumulative value only counts live applications. Also the score tiers the budget
// panel needs (a tier is funded only if every case at that score fits).
function waterM05Ranked (req) {
  delete require.cache[require.resolve(waterM05CasesPath)]
  delete require.cache[require.resolve(waterM05AnswersPath)]
  const answers = require(waterM05AnswersPath)
  const maps = waterM05Maps(req)
  // A late application (closedOnly) only exists once the application window has closed.
  const windowClosed = !!(req.session && req.session.data && req.session.data.waterM05Window === 'closed')
  const cases = waterM05ScenarioCases(req).filter(function (c) { return !c.closedOnly || windowClosed })
  const sbiCount = {}
  cases.forEach(function (c) { sbiCount[c.sbi] = (sbiCount[c.sbi] || 0) + 1 })
  // Capping: the applications for one SBI can only add up to the cap (cumulatively, best score
  // first, earliest date breaking a tie). Applications still in play or already progressed take
  // part, so a capped value stays put once the list is progressed. Value is kept; the capped
  // value is what ranking and cumulative value use.
  const capped = {}
  const used = {}
  cases.filter(function (c) { const s = waterM05StatusOf(c, maps); return s === 'Application received' || s === 'Progressed' })
    .sort(function (a, b) { return (b.score - a.score) || (grassDateVal(a.date) - grassDateVal(b.date)) || (a.id < b.id ? -1 : 1) })
    .forEach(function (c) {
      const room = Math.max(0, WATERM05_SBI_CAP - (used[c.sbi] || 0))
      capped[c.id] = Math.min(c.value, room)
      used[c.sbi] = (used[c.sbi] || 0) + capped[c.id]
    })
  const effValue = function (c) { return capped[c.id] === undefined ? c.value : capped[c.id] }
  const rows = cases.map(function (c) {
    const status = waterM05StatusOf(c, maps)
    const live = status === 'Application received'
    return Object.assign({}, c, {
      dateVal: grassDateVal(c.date), status: status, tag: WATERM05_STATUS_TAG[status], live: live,
      removed: status === 'Rejected' || status === 'Rejected as duplicate', multi: sbiCount[c.sbi] > 1,
      value: effValue(c), originalValue: c.value, originalDisplay: wdGbp(c.value), capped: effValue(c) !== c.value,
      valueDisplay: wdGbp(effValue(c)), valueK: (effValue(c) / 1000).toFixed(1),
      stage: status === 'Progressed' ? 'Agreement' : (live ? 'Application' : '—')
    })
  })
  rows.sort(function (a, b) { return (WATERM05_STATUS_ORDER.indexOf(a.status) - WATERM05_STATUS_ORDER.indexOf(b.status)) || (b.score - a.score) || (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1) })
  let running = 0
  const tiers = []
  rows.forEach(function (r, i) {
    r.rank = i + 1
    if (!r.live) { r.cumulative = null; r.cumulativeDisplay = '–'; return }
    running += r.value
    r.cumulative = running
    r.cumulativeDisplay = wdGbp(running)
    const t = tiers[tiers.length - 1]
    if (t && t.score === r.score) { t.count++; t.cumulative = running } else tiers.push({ score: r.score, count: 1, cumulative: running })
  })
  return { rows: rows, tiers: tiers, answers: answers }
}
// What "within the budget" means for a budget: every live application at or above the
// lowest score whose whole tier fits.
// Attrition %: the number of cases that fit the budget (whole score groups) is increased by
// the attrition % (25% -> about a quarter more cases), then rounded to the nearest whole
// score group, so the line moves down. Alternatively a pass score can be set directly, which
// gives the same result as the attrition % that reaches it (the implied attrition).
// Never a split group; never fewer cases than the budget fits; never more than 100% extra.
function waterM05WithinBudget (base, budget, attrition, pass) {
  attrition = attrition || 0
  const tiers = base.tiers
  let k0 = 0
  while (k0 < tiers.length && tiers[k0].cumulative <= budget) k0++
  const cc = []
  tiers.reduce(function (n, t, idx) { n += t.count; cc[idx] = n; return n }, 0)
  const baseCount = k0 ? cc[k0 - 1] : 0
  let k = k0
  if (baseCount && pass !== null && pass !== undefined) {
    // cases at or above the pass score
    let idx = -1
    tiers.forEach(function (t, n) { if (t.score >= pass) idx = n })
    k = Math.max(k0, idx + 1)
  } else if (attrition && baseCount) {
    const target = baseCount * (1 + attrition / 100)
    let best = k0
    let bestDiff = Math.abs(baseCount - target)
    for (let t = k0; t < tiers.length; t++) {
      const diff = Math.abs(cc[t] - target)
      if (diff <= bestDiff) { best = t + 1; bestDiff = diff }
      if (cc[t] > target) break
    }
    k = best
  }
  while (k > k0 && baseCount && (cc[k - 1] / baseCount - 1) * 100 > 100) k--
  const impliedAttrition = baseCount && k ? Math.round((cc[k - 1] / baseCount - 1) * 100) : 0
  const minScore = k ? tiers[k - 1].score : null
  const within = minScore === null ? [] : base.rows.filter(function (r) { return r.live && r.score >= minScore })
  const allocated = k ? tiers[k - 1].cumulative : 0
  return {
    budget: budget, attrition: impliedAttrition, baseCount: baseCount, target: Math.round(baseCount * (1 + impliedAttrition / 100)),
    minScore: minScore, withinCount: within.length, allocated: allocated, unspent: budget - allocated,
    toProgress: within.filter(function (r) { return r.status === 'Application received' })
  }
}
function waterM05PassParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? null : n
}
function waterM05AttritionParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? 0 : Math.min(100, n)
}
function waterM05BudgetParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? WATERM05_DEFAULT_BUDGET : n
}
// Issues for Clean the list: one per SBI with more than one application. Four states: Not started; In progress (the Set to In progress button on the issue); Contacted customer (Contact customer button); Completed (Completed button).
// Re-open checks on a Completed issue puts it back to In progress.
function waterM05Issues (req, base) {
  const d = (req.session && req.session.data) || {}
  const st = d.waterM05IssueState || {}
  const issueMap = {}
  base.rows.forEach(function (r) { if (r.multi) (issueMap[r.sbi] = issueMap[r.sbi] || []).push(r) })
  return Object.keys(issueMap).sort().map(function (sbi) {
    const rs = issueMap[sbi]
    // Value of the applications still open: withdrawn and rejected (incl. as duplicate) cases are left out
    const liveValue = rs.filter(function (r) { return !/^(Withdrawn|Rejected)/.test(r.status) }).reduce(function (n, r) { return n + r.originalValue }, 0)
    // e.g. '2 withdrawn, 1 rejected', shown after the number of applications
    const outNote = ['Withdrawn', 'Rejected'].map(function (word) {
      const n = rs.filter(function (r) { return r.status.indexOf(word) === 0 }).length
      return n ? n + ' ' + word.toLowerCase() : ''
    }).filter(Boolean).join(', ')
    return { sbi: sbi, business: base.answers.waterBusinessName(rs[0]), who: (d.waterM05Who || {})[sbi] || '', count: rs.length, outNote: outNote, valueDisplay: wdGbp(liveValue), state: st[sbi] === 'complete' ? 'done' : (st[sbi] === 'contacted' ? 'contacted' : (st[sbi] === 'open' ? 'started' : 'new')) }
  })
}
// Window closed scenario: the cleaning from the window-open state is done (duplicates rejected, issues
// owned and completed) and only the late application on SBI 613048257 is left open. Switching back to
// Window open takes the seeded work out again so that state starts with three open issues.
const WATERM05_SEED = {
  rejected: { '300245': '301489', '301085': '301489', '300348': '301305', '300819': '301483' },
  who: { '244666513': 'M Walker', '824231248': 'R Singh', '613048257': 'A Jones' },
  state: { '244666513': 'complete', '824231248': 'complete', '613048257': 'open' }
}
function waterM05SeedWindow (req, state) {
  const d = waterM05Session(req)
  const cases = require(waterM05CasesPath).cases
  const idOf = function (seed) { const c = cases.filter(function (x) { return String(x.seed) === seed })[0]; return c ? c.id : null }
  if (state === 'closed' && !d.waterM05ClosedSeeded) {
    const now = new Date()
    d.waterM05ClosedSeeded = true
    Object.keys(WATERM05_SEED.rejected).forEach(function (seed) {
      const id = idOf(seed)
      if (!id || d.waterM05Removed[id]) return
      const sbi = cases.filter(function (c) { return c.id === id })[0].sbi
      const by = (d.waterM05Who || {})[sbi] || WATERM05_SEED.who[sbi] || WATERM05_USER
      const note = 'Duplicate of ' + idOf(WATERM05_SEED.rejected[seed]) + ' found while cleaning the list.'
      d.waterM05Removed[id] = { ts: now.getTime(), display: waterM05Stamp(now), iso: now.toISOString(), by: by, note: note, noteId: 'seed' + id }
      d.waterM05Notes[id] = [{ id: 'seed' + id, ts: now.getTime(), display: waterM05Stamp(now), iso: now.toISOString(), reason: 'Application rejected', note: note, by: by, kind: 'rejected' }].concat(d.waterM05Notes[id] || [])
    })
    d.waterM05Who = d.waterM05Who || {}
    Object.keys(WATERM05_SEED.who).forEach(function (sbi) { if (!d.waterM05Who[sbi]) d.waterM05Who[sbi] = WATERM05_SEED.who[sbi] })
    Object.keys(WATERM05_SEED.state).forEach(function (sbi) { if (!d.waterM05IssueState[sbi]) d.waterM05IssueState[sbi] = WATERM05_SEED.state[sbi] })
  } else if (state === 'open' && d.waterM05ClosedSeeded) {
    d.waterM05ClosedSeeded = false
    Object.keys(WATERM05_SEED.rejected).forEach(function (seed) {
      const id = idOf(seed)
      if (!id) return
      delete d.waterM05Removed[id]; delete d.waterM05Notes[id]
    })
    Object.keys(WATERM05_SEED.who).forEach(function (sbi) { delete (d.waterM05Who || {})[sbi] })
    Object.keys(WATERM05_SEED.state).forEach(function (sbi) {
      delete d.waterM05IssueState[sbi]
      // Contact notes on the issue's cases go with its state.
      cases.filter(function (c) { return c.sbi === sbi }).forEach(function (c) {
        if ((d.waterM05Notes || {})[c.id]) d.waterM05Notes[c.id] = d.waterM05Notes[c.id].filter(function (n) { return n.kind !== 'contacted' })
      })
    })
  }
}
function waterM05View (req) {
  const d = req.session && req.session.data
  if (d) delete d.waterM05Flash // opening the list means a removal banner has gone
  if (d && (req.query.window === 'open' || req.query.window === 'closed')) {
    d.waterM05Window = req.query.window
    req.res.locals.waterM05Scenario = req.query.window === 'closed' ? 'current' : 'early'
    waterM05SeedWindow(req, req.query.window)
  }
  const tab = WATERM05_TABS.indexOf(req.query.tab) === -1 ? 'dedupe' : req.query.tab
  const base = waterM05Ranked(req)
  let rows = base.rows.slice()
  if (tab === 'dedupe') rows = rows.filter(function (r) { return r.multi })
  // Withdrawn and rejected cases are not part of the modelled list; All cases still has every one.
  if (tab === 'ranking') rows = rows.filter(waterM05InModel)
  if (tab === 'all') rows.forEach(function (r) { r.business = base.answers.waterBusinessName(r) })
  const search = (req.query.searchWater !== undefined ? req.query.searchWater : '').toString()
  const term = search.trim().toLowerCase()
  if (term) rows = rows.filter(function (r) { return r.id.toLowerCase().indexOf(term) !== -1 || r.sbi.indexOf(term) !== -1 })
  // Default orders: ranking = the ranking itself, dedupe = grouped by SBI, all = by date, most recent first.
  const keys = WATERM05_SORT_KEYS[tab]
  const defaultSort = tab === 'ranking' ? 'rank' : (tab === 'dedupe' ? 'sbi' : 'date')
  const sort = keys.indexOf(req.query.sort) === -1 ? defaultSort : req.query.sort
  const dir = req.query.dir === 'desc' || (tab === 'all' && keys.indexOf(req.query.sort) === -1) ? 'desc' : 'asc'
  if (sort !== 'rank') {
    const f = dir === 'desc' ? -1 : 1
    const val = function (r) {
      if (sort === 'date') return r.dateVal
      if (sort === 'value') return r.originalValue
      if (sort === 'cumulative') return r.cumulative === null ? Infinity : r.cumulative
      if (sort === 'business') return String(r.business).toLowerCase()
      return r[sort]
    }
    rows.sort(function (a, b) {
      const av = val(a); const bv = val(b)
      const c = av < bv ? -1 : av > bv ? 1 : 0
      // within a group (e.g. one SBI) show the best score first
      return c * f || (b.score - a.score) || (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1)
    })
  }
  const flash = d && d.waterM05ListFlash
  if (d) delete d.waterM05ListFlash
  // The state of the application window: 'open' (inputs can change, the list cannot be progressed)
  // or 'closed' (the modelled list can be progressed). Set from the index links, then remembered.
  const windowState = (d && d.waterM05Window) || 'open'
  // SBIs where capping has occurred (the applications add up to more than the cap).
  const bySbi = {}
  base.rows.forEach(function (r) { if (r.live) (bySbi[r.sbi] = bySbi[r.sbi] || []).push(r) })
  const cappedSbis = []
  const capSeen = {}
  base.rows.forEach(function (r) {
    if (!r.capped || capSeen[r.sbi]) return
    capSeen[r.sbi] = true
    const rs = base.rows.filter(function (x) { return x.sbi === r.sbi && (x.live || x.status === 'Progressed') })
    cappedSbis.push({
      sbi: r.sbi, business: base.answers.waterBusinessName(r), count: rs.length,
      cappedCount: rs.filter(function (x) { return x.capped }).length,
      totalDisplay: wdGbp(rs.reduce(function (t, x) { return t + x.originalValue }, 0)),
      cappedTotalDisplay: wdGbp(rs.reduce(function (t, x) { return t + x.value }, 0))
    })
  })
  cappedSbis.sort(function (a, b) { return a.sbi < b.sbi ? -1 : 1 })
  // "Cleaning finished" is recorded once from Clean the list; the success banner shows once on Scoring and ranking.
  const cleaning = (d && d.waterM05CleaningFinished) || null
  const cleanFlash = !!(d && d.waterM05CleanFlash)
  if (d && tab === 'ranking') delete d.waterM05CleanFlash
  // Readiness summary inputs: scores of applications still awaiting a decision, and SBIs with more than one of them.
  const liveScores = base.rows.filter(function (r) { return r.status === 'Application received' }).map(function (r) { return r.score })
  const multiSbis = []
  Object.keys(bySbi).forEach(function (sbi) { if (bySbi[sbi].length > 1) multiSbis.push(bySbi[sbi].map(function (r) { return r.score })) })
  // SBIs with more than one application, for the "Review a single SBI" autocomplete on Clean the list.
  const sbiOptions = []
  const seenOpt = {}
  base.rows.forEach(function (r) {
    if (!r.multi || seenOpt[r.sbi]) return
    seenOpt[r.sbi] = true
    sbiOptions.push({ sbi: r.sbi, business: base.answers.waterBusinessName(r) })
  })
  sbiOptions.sort(function (x, y) { return x.sbi < y.sbi ? -1 : 1 })
  // Every SBI on the list, for the search autocomplete on Model the list.
  const allSbiOptions = []
  const seenAll = {}
  base.rows.filter(waterM05InModel).forEach(function (r) {
    if (seenAll[r.sbi]) return
    seenAll[r.sbi] = true
    allSbiOptions.push({ sbi: r.sbi, business: base.answers.waterBusinessName(r) })
  })
  allSbiOptions.sort(function (x, y) { return x.sbi < y.sbi ? -1 : 1 })
  // All cases search suggestions: every Case ID, then every SBI once.
  const caseOptions = tab !== 'all' ? [] : base.rows.map(function (r) { return { value: r.id, business: base.answers.waterBusinessName(r) } })
    .concat(base.rows.filter(function (r, n) { return base.rows.findIndex(function (x) { return x.sbi === r.sbi }) === n }).map(function (r) { return { value: r.sbi, business: base.answers.waterBusinessName(r) } }))
  const issues = waterM05Issues(req, base)
  const issuesDone = issues.filter(function (j) { return j.state === 'done' }).length
  return { caseOptions: caseOptions, issues: issues, issuesDone: issuesDone, sbiOptions: sbiOptions, cleaning: cleaning, cleanFlash: cleanFlash, liveScores: liveScores, multiSbis: multiSbis, openIssues: issues.length - issuesDone, allSbiOptions: allSbiOptions, cappedSbis: cappedSbis, windowState: windowState, cap: WATERM05_SBI_CAP, capDisplay: wdGbp(WATERM05_SBI_CAP), tab: tab, rows: rows, total: rows.length, sort: sort, dir: dir, search: search, tiers: base.tiers, defaultBudget: WATERM05_DEFAULT_BUDGET, flash: flash || null }
}
// An issue: the applications on one SBI. A Completed issue is read only, with Re-open checks.
function waterM05IssueRows (base, sbi) {
  return base.rows.filter(function (r) { return r.sbi === sbi && r.multi }).sort(function (a, b) { return (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1) })
}
// Who owns an issue: one of four caseworkers, or blank. Set from the Assign screen.
const WATERM05_WHO = ['A Jones', 'M Walker', 'R Singh', 'T Okafor']
// Assign screen (same pattern as Grasslands): tick issues on Clean the list, choose Assign, pick a caseworker.
function waterM05SelectedSbis (req) {
  const v = req.query.sbi
  return (Array.isArray(v) ? v : (v ? [v] : [])).map(String).filter(function (x) { return /^[0-9]+$/.test(x) })
}
router.get('/WaterManagementM05/issue-assign', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const ids = waterM05SelectedSbis(req)
  const picked = waterM05Issues(req, waterM05Ranked(req)).filter(function (j) { return ids.indexOf(j.sbi) !== -1 })
  const selected = picked.map(function (j) {
    return Object.assign({}, j, { removeIds: picked.filter(function (o) { return o.sbi !== j.sbi }).map(function (o) { return o.sbi }) })
  })
  res.render('WaterManagementM05/assign', { openIssues: waterM05Issues(req, waterM05Ranked(req)).filter(function (j) { return j.state !== 'done' }).length, selected: selected, caseworkers: WATERM05_WHO, anyAssigned: selected.some(function (j) { return j.who }) })
})
router.get('/WaterManagementM05/issue-assign-confirm', function (req, res) {
  const d = req.session.data
  d.waterM05Who = d.waterM05Who || {}
  const who = String(req.query.assignee || '')
  if (WATERM05_WHO.indexOf(who) !== -1) {
    waterM05SelectedSbis(req).forEach(function (sbi) { d.waterM05Who[sbi] = who })
  }
  req.session.save(function () { res.redirect('/WaterManagementM05/caselist?tab=dedupe') })
})
// Compare every application on one SBI side by side (opens in a new tab from the issue).
router.get('/WaterManagementM05/compare', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterM05Ranked(req)
  const rows = waterM05IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementM05/caselist?tab=dedupe')
  const compare = require('./data/water-compare.js').buildCompare(rows, require(waterM05AnswersPath).waterApplication)
  res.render('WaterManagementM05/compare', { sbi: sbi, business: base.answers.waterBusinessName(rows[0]), compare: compare })
})
// Download the same comparison as a CSV: one row per question, one column per application.
router.get('/WaterManagementM05/compare.csv', function (req, res) {
  const sbi = String(req.query.sbi || '')
  const base = waterM05Ranked(req)
  const rows = waterM05IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementM05/caselist?tab=dedupe')
  const compare = require('./data/water-compare.js').buildCompare(rows, require(waterM05AnswersPath).waterApplication)
  const clean = function (v) {
    if (v === null || v === undefined) return 'Not asked'
    return String(v).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&middot;/g, '-').replace(/&nbsp;/g, ' ').replace(/&pound;/g, '£').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').trim()
  }
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Section', 'Question'].concat(compare.cases.map(function (c) { return 'Case ' + c.id })).map(q).join(',')]
  compare.sections.forEach(function (sec) {
    sec.rows.forEach(function (r) { lines.push([sec.title, r.label].concat(r.values.map(clean)).map(q).join(',')) })
  })
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="compare-sbi-' + sbi + '.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.get('/WaterManagementM05/issue', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterM05Ranked(req)
  const rows = waterM05IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementM05/caselist?tab=dedupe')
  const d = waterM05Session(req)
  // What each application is asking to build, from its application data (shown in the issue table).
  const waterApp = require(waterM05AnswersPath).waterApplication
  rows.forEach(function (r) {
    const app = waterApp(r)
    const resType = app.items.chosen.filter(function (x) { return /reservoir/i.test(x) })[0]
    r.reservoir = app.items.reservoir ? (resType || 'Reservoir') + ', ' + app.items.reservoir : ''
    r.tank = app.items.tank || ''
    r.pipework = app.items.main || ''
    r.sources = (app.waterSources || []).join(', ')
    r.loc = app.loc
  })
  // Capping issue: the open applications on this SBI (not withdrawn or rejected) add up to more than the £300K cap
  const openTotal = rows.filter(function (r) { return !/^(Withdrawn|Rejected)/.test(r.status) }).reduce(function (n, r) { return n + r.originalValue }, 0)
  res.render('WaterManagementM05/issue', { view: { tiers: base.tiers, defaultBudget: WATERM05_DEFAULT_BUDGET }, openIssues: waterM05Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, capping: openTotal > WATERM05_SBI_CAP, openTotalDisplay: wdGbp(openTotal), capDisplay: wdGbp(WATERM05_SBI_CAP), sbi: sbi, business: base.answers.waterBusinessName(rows[0]), started: d.waterM05IssueState[sbi] === 'open', rows: rows, complete: d.waterM05IssueState[sbi] === 'complete', contacted: d.waterM05IssueState[sbi] === 'contacted', who: (d.waterM05Who || {})[sbi] || '' })
})
// Set to In progress: Not started -> In progress. Only then are Contact customer and Completed offered.
router.post('/WaterManagementM05/issue-start', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterM05Session(req)
  if (waterM05IssueRows(waterM05Ranked(req), sbi).length && !d.waterM05IssueState[sbi]) d.waterM05IssueState[sbi] = 'open'
  req.session.save(function () { res.redirect('/WaterManagementM05/issue?sbi=' + encodeURIComponent(sbi)) })
})
// Contact customer: the caseworker has already written to the customer in the CRM. A page asks for the CRM ID
// (mandatory) and a note (optional). Confirm moves the issue to Contacted customer and adds them as a case note to
// every case on the SBI. The note itself is not shown on the issue screens.
function waterM05RenderContact (req, res, sbi, extra) {
  const base = waterM05Ranked(req)
  const rows = waterM05IssueRows(base, sbi)
  res.render('WaterManagementM05/issue-contact', Object.assign({ openIssues: waterM05Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, sbi: sbi, business: base.answers.waterBusinessName(rows[0]), count: rows.length, crmId: '', contactNote: '', error: '' }, extra || {}))
}
router.get('/WaterManagementM05/issue-contact', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const d = waterM05Session(req)
  if (!waterM05IssueRows(waterM05Ranked(req), sbi).length) return res.redirect('/WaterManagementM05/caselist?tab=dedupe')
  if (d.waterM05IssueState[sbi] !== 'open') return res.redirect('/WaterManagementM05/issue?sbi=' + encodeURIComponent(sbi))
  waterM05RenderContact(req, res, sbi)
})
router.post('/WaterManagementM05/issue-contact', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterM05Session(req)
  const rows = waterM05IssueRows(waterM05Ranked(req), sbi)
  const back = '/WaterManagementM05/issue?sbi=' + encodeURIComponent(sbi)
  if (!rows.length || d.waterM05IssueState[sbi] !== 'open') return res.redirect(back)
  const crmId = String(req.body.crmId || '').trim().slice(0, 40)
  const contactNote = String(req.body.contactNote || '').replace(/\r\n/g, '\n').trim()
  if (!crmId) return waterM05RenderContact(req, res, sbi, { contactNote: contactNote, error: 'Enter the CRM ID' })
  const now = new Date()
  const rec = { id: String(now.getTime()), ts: now.getTime(), display: waterM05Stamp(now), iso: now.toISOString(), reason: 'Customer contacted', note: 'CRM ID: ' + crmId + (contactNote ? '\n\n' + contactNote : ''), by: waterM05Author(d, sbi), kind: 'contacted' }
  rows.forEach(function (row) { d.waterM05Notes[row.id] = [Object.assign({}, rec)].concat(d.waterM05Notes[row.id] || []) })
  d.waterM05IssueState[sbi] = 'contacted'
  req.session.save(function () { res.redirect(back) })
})
// Completed: always asks first, whatever state the issue is in.
router.get('/WaterManagementM05/issue-complete', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterM05Ranked(req)
  const rows = waterM05IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementM05/caselist?tab=dedupe')
  const d = waterM05Session(req)
  if (d.waterM05IssueState[sbi] === 'complete') return res.redirect('/WaterManagementM05/issue?sbi=' + sbi)
  res.render('WaterManagementM05/issue-complete', { openIssues: waterM05Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, sbi: sbi, business: base.answers.waterBusinessName(rows[0]) })
})
router.post('/WaterManagementM05/issue-complete', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterM05Session(req)
  if (waterM05IssueRows(waterM05Ranked(req), sbi).length) d.waterM05IssueState[sbi] = 'complete'
  req.session.save(function () { res.redirect('/WaterManagementM05/caselist?tab=dedupe') })
})
// Re-open checks: back to In progress, no confirmation.
router.post('/WaterManagementM05/issue-reopen', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterM05Session(req)
  if (d.waterM05IssueState[sbi] === 'complete') d.waterM05IssueState[sbi] = 'open'
  req.session.save(function () { res.redirect('/WaterManagementM05/issue?sbi=' + encodeURIComponent(sbi)) })
})
// Start page for the Water grant: budget stats and bar, the number of cleaning issues, a link to the tabbed page.
router.get('/WaterManagementM05/start', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const view = waterM05View(req)
  const counts = { new: 0, started: 0, contacted: 0, done: 0 }
  view.issues.forEach(function (j) { counts[j.state] = (counts[j.state] || 0) + 1 })
  res.render('WaterManagementM05/start', { view: view, counts: counts })
})
router.get('/WaterManagementM05/caselist', function (req, res) {
  res.set('Cache-Control', 'no-store')
  res.render('WaterManagementM05/caselist', { view: waterM05View(req) })
})

// Progress list: moves every application currently within the budget (the budget the
// caseworker has set on the page) to Progressed. Confirmation page first.
// Download the modelled list as a CSV: every case in ranking order with the budget line the page is
// showing (budget, attrition and pass score come from the page, as they do for Progress list).
router.get('/WaterManagementM05/ranking.csv', function (req, res) {
  const base = waterM05Ranked(req)
  const plan = waterM05WithinBudget(base, waterM05BudgetParam(req.query.budget), waterM05AttritionParam(req.query.attrition), waterM05PassParam(req.query.pass))
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Rank', 'Case ID', 'SBI', 'Score (%)', 'Grant value', 'Capped value', 'Cumulative value', 'Date', 'Status', 'Within the budget line'].map(q).join(',')]
  base.rows.filter(waterM05InModel).forEach(function (r) {
    const inLine = r.live && plan.minScore !== null && r.score >= plan.minScore
    lines.push([r.rank, r.id, r.sbi, r.score, r.originalValue, r.capped ? r.value : '', r.cumulative === null ? '' : r.cumulative, r.date, r.status, r.live ? (inLine ? 'Yes' : 'No') : ''].map(q).join(','))
  })
  lines.push('')
  lines.push([q('Total budget'), q(plan.budget), q('Allocated'), q(plan.allocated), q('Minimum score'), q(plan.minScore === null ? '' : plan.minScore)].join(','))
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="scoring-and-ranking.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.get('/WaterManagementM05/progress-list', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const plan = waterM05WithinBudget(waterM05Ranked(req), waterM05BudgetParam(req.query.budget), waterM05AttritionParam(req.query.attrition), waterM05PassParam(req.query.pass))
  const issues = waterM05Issues(req, waterM05Ranked(req))
  const open = issues.filter(function (j) { return j.state !== 'done' })
  res.render('WaterManagementM05/progress-list', { openIssues: open.length, totalIssues: issues.length, plan: plan, budgetDisplay: wdGbp(plan.budget), allocatedDisplay: wdGbp(plan.allocated), unspentDisplay: wdGbp(Math.abs(plan.unspent)) })
})
// CSV of the applications the confirmation page is about to progress (same budget, attrition, pass and minimum score).
router.get('/WaterManagementM05/progress-list.csv', function (req, res) {
  const base = waterM05Ranked(req)
  const plan = waterM05WithinBudget(base, waterM05BudgetParam(req.query.budget), waterM05AttritionParam(req.query.attrition), waterM05PassParam(req.query.pass))
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Rank', 'Case ID', 'SBI', 'Business', 'Score (%)', 'Value (GBP)', 'Capped value (GBP)', 'Cumulative value (GBP)', 'Date', 'Reservoir', 'Water storage tank', 'Distribution main', 'Total item cost (GBP)', 'Items'].join(',')]
  plan.toProgress.forEach(function (r) {
    const it = base.answers.waterApplication(r).items
    lines.push([r.rank, r.id, r.sbi, q(base.answers.waterBusinessName(r)), r.score, r.originalValue, r.capped ? r.value : '', r.cumulative, q(r.date), q(it.reservoir || ''), q(it.tank || ''), q(it.main || ''), it.rawTotal, q((it.lines || []).join(';\n'))].join(','))
  })
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="applications-to-progress.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.post('/WaterManagementM05/progress-list', function (req, res) {
  const plan = waterM05WithinBudget(waterM05Ranked(req), waterM05BudgetParam(req.body.budget), waterM05AttritionParam(req.body.attrition), waterM05PassParam(req.body.pass))
  const d = waterM05Session(req)
  d.waterM05Progressed = d.waterM05Progressed || {}
  const now = new Date()
  plan.toProgress.forEach(function (r) {
    d.waterM05Progressed[r.id] = { ts: now.getTime(), display: waterM05Stamp(now), iso: now.toISOString(), by: waterM05Author(d, r.sbi), budget: plan.budget, attrition: plan.attrition }
  })
  d.waterM05ListFlash = { count: plan.toProgress.length, budget: wdGbp(plan.budget), attrition: plan.attrition, minScore: plan.minScore }
  // Save before redirecting (the kit writes session files after the redirect goes out).
  req.session.save(function () { res.redirect('/WaterManagementM05/caselist?tab=ranking') })
})

// Application page for a case on the list (one accordion section per application
// question). All the made-up answers and scores come from
// data/water-management-answers.js, which also drives the caselist Score column.
const waterM05AnswersPath = path.join(__dirname, 'data', 'water-management-m05-answers.js')
// Old standalone application URL: every application is a case now, so open its tab.
router.get('/WaterManagementM05/application', function (req, res) {
  res.redirect('/WaterManagementM05/case/application?id=' + encodeURIComponent(req.query.id || ''))
})

// ============================================================
// Water management CASES (every one of the 200 applications).
// A case has Tasks / Application / Timeline / Notes, in the Grasslands order.
//   Tasks: a task list with ONE task, "Check for duplication" (decision: No duplicate ->
//   status Complete, Duplicate -> red Duplicate tag), then an Outcome with three options -
//   Remove application, Withdraw application, Progress application. An outcome does not
//   need the task to be done first (it can be done offline). Picking one reveals its
//   mandatory note on this Tasks screen; Continue opens a confirmation page showing the
//   note, and Confirm records it. An outcome is final: the case reloads as "Case removed / withdrawn /
//   progressed" with a success banner (shown once).
// Kept in the session:
//   data.waterM05Dup[id]       = { decision: 'duplicate' | 'no-duplicate', ts, display, iso, by }
//   data.waterM05Removed[id]   = outcome record  -> status Rejected
//   data.waterM05Rejected[id]  = outcome record  -> status Rejected as duplicate
//   data.waterM05WithdrawnDup[id] -> Withdrawn as duplicate;  data.waterM05Returned[id] -> Returned to customer
//   data.waterM05Withdrawn[id] = outcome record  -> status Withdrawn
//   data.waterM05Progressed[id]= outcome record (or a bulk record from Progress list, no note)
//   data.waterM05Notes[id]     = [ { id, ts, display, iso, reason, note, by, kind } ]  newest first
// outcome record = { ts, display, iso, by, note, noteId }
// ============================================================
const WATERM05_USER = 'A Jones'
const WATERM05_OUTCOMES = {
  withdraw: {
    store: 'waterM05Withdrawn', kind: 'withdrawn', menu: 'Withdraw application', menuHint: 'The applicant has withdrawn it. Takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to withdraw this application?',
    bullets: ['mark it as withdrawn', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for withdrawing this application.',
    button: 'Confirm withdrawal', error: 'Enter a note explaining why this application is being withdrawn',
    reason: 'Application withdrawn', title: 'Case withdrawn', done: 'withdrawn',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Withdrawn'
  },
  withdrawdup: {
    store: 'waterM05WithdrawnDup', kind: 'withdrawn-duplicate', menu: 'Withdraw as duplicate', menuHint: 'The applicant has withdrawn it because it is a duplicate. Takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to withdraw this application as a duplicate?',
    bullets: ['mark it as withdrawn as a duplicate', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for withdrawing this application as a duplicate.',
    button: 'Confirm withdrawal', error: 'Enter a note explaining why this application is being withdrawn as a duplicate',
    reason: 'Application withdrawn as a duplicate', title: 'Case withdrawn as a duplicate', done: 'withdrawn as a duplicate',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Withdrawn'
  },
  reject: {
    store: 'waterM05Removed', kind: 'rejected', menu: 'Reject application', menuHint: 'Rejects it, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to reject this application?',
    bullets: ['reject the application', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for rejecting this application.',
    button: 'Confirm rejection', error: 'Enter a note explaining why you are rejecting this application',
    reason: 'Application rejected', title: 'Case rejected', done: 'rejected',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Rejected'
  },
  rejectdup: {
    store: 'waterM05Rejected', kind: 'rejected-duplicate', menu: 'Reject as duplicate', menuHint: 'Rejects it as a duplicate, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to reject this application as a duplicate?',
    bullets: ['reject it as a duplicate', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for rejecting this application as a duplicate.',
    button: 'Confirm rejection', error: 'Enter a note explaining why you are rejecting this application as a duplicate',
    reason: 'Application rejected as a duplicate', title: 'Case rejected as a duplicate', done: 'rejected as a duplicate',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Rejected'
  },
  return: {
    store: 'waterM05Returned', kind: 'returned', menu: 'Return to customer', menuHint: 'Sends it back to the customer, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to return this application to the customer?',
    bullets: ['return the application to the customer', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for returning this application to the customer.',
    button: 'Confirm return', error: 'Enter a note explaining why you are returning this application to the customer',
    reason: 'Application returned to customer', title: 'Case returned to customer', done: 'returned to the customer',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Returned'
  },
  // Not a decision a caseworker can make: only used to describe a case moved on by the bulk Progress list.
  progress: { store: 'waterM05Progressed', kind: 'progressed', title: 'Case progressed', done: 'progressed', after: 'It has moved to the next stage.', summary: 'Progressed' }
}
// The decisions offered on a case, in the order shown.
const WATERM05_MENU = ['withdraw', 'reject', 'return']
// Who a note or decision is recorded against: the person the SBI's issue is assigned to, otherwise the signed-in user.
function waterM05Author (d, sbi) {
  return (d.waterM05Who || {})[sbi] || WATERM05_USER
}
function waterM05Stamp (d) {
  const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  let h = d.getHours()
  const ap = h >= 12 ? 'pm' : 'am'
  h = h % 12 || 12
  return d.getDate() + ' ' + m[d.getMonth()] + ' ' + d.getFullYear() + ' at ' + h + ':' + String(d.getMinutes()).padStart(2, '0') + ap
}
function waterM05Session (req) {
  const d = req.session.data
  d.waterM05Rejected = d.waterM05Rejected || {}
  d.waterM05Capped = d.waterM05Capped || {}
  d.waterM05IssueState = d.waterM05IssueState || {}
  d.waterM05Removed = d.waterM05Removed || {}
  d.waterM05WithdrawnDup = d.waterM05WithdrawnDup || {}
  d.waterM05Returned = d.waterM05Returned || {}
  d.waterM05Withdrawn = d.waterM05Withdrawn || {}
  d.waterM05Progressed = d.waterM05Progressed || {}
  d.waterM05Notes = d.waterM05Notes || {}
  return d
}
// Context for a case page (any of the 200 applications), or null for an unknown ID.
function waterM05CaseCtx (req, id) {
  delete require.cache[require.resolve(waterM05CasesPath)]
  delete require.cache[require.resolve(waterM05AnswersPath)]
  const answers = require(waterM05AnswersPath)
  const cases = waterM05ScenarioCases(req)
  const c = cases.find(function (x) { return x.id === id })
  if (!c) return null
  const d = waterM05Session(req)
  const maps = waterM05Maps(req)
  const windowClosed = d.waterM05Window === 'closed'
  const others = cases.filter(function (x) { return x.sbi === c.sbi && (!x.closedOnly || windowClosed) }).map(function (x) {
    const st = waterM05StatusOf(x, maps)
    // likely: the same score and grant value as this case (from the data, so it does not
    // change when a case is removed and shows as 0%)
    return { id: x.id, isThis: x.id === id, status: st, tag: WATERM05_STATUS_TAG[st] }
  })
  const caseStatus = waterM05StatusOf(c, maps)
  // The one outcome record this case has, if any (a bulk Progress list record has no note).
  let outcome = null
  const typeOf = { 'Rejected as duplicate': 'rejectdup', 'Rejected': 'reject', 'Returned to customer': 'return', 'Withdrawn as duplicate': 'withdrawdup', 'Progressed': 'progress' }
  if (typeOf[caseStatus]) outcome = Object.assign({ type: typeOf[caseStatus] }, d[WATERM05_OUTCOMES[typeOf[caseStatus]].store][id])
  else if (caseStatus === 'Withdrawn' && d.waterM05Withdrawn[id]) outcome = Object.assign({ type: 'withdraw' }, d.waterM05Withdrawn[id])
  if (outcome && outcome.budget) outcome.budgetDisplay = wdGbp(outcome.budget)
  return {
    c: c, profile: answers.waterProfileFor(c), others: others, caseStatus: caseStatus,
    final: caseStatus !== 'Application received', outcome: outcome,
    seededWithdrawn: caseStatus === 'Withdrawn' && !d.waterM05Withdrawn[id],
    notes: d.waterM05Notes[id] || []
  }
}
function waterM05CaseOr (req, res, id) {
  res.set('Cache-Control', 'no-store')
  const ctx = waterM05CaseCtx(req, id)
  if (!ctx) res.redirect('/WaterManagementM05/caselist')
  return ctx
}
function waterM05GoTasks (res, id, extra) { res.redirect('/WaterManagementM05/case/tasks?id=' + id + (extra || '')) }

router.get('/WaterManagementM05/case/tasks', function (req, res) {
  const ctx = waterM05CaseOr(req, res, req.query.id)
  if (!ctx) return
  waterM05RenderTasks(req, res, ctx)
})
function waterM05RenderTasks (req, res, ctx, extra) {
  const d = waterM05Session(req)
  // The success banner belongs to the redirect straight after an outcome: show it once,
  // then clear the flag (and the page is no-store so Back never replays it).
  ctx.justDone = d.waterM05Flash === ctx.c.id
  delete d.waterM05Flash
  ctx.outcomeError = req.query.error === 'outcome'
  ctx.outcomes = WATERM05_OUTCOMES
  ctx.menu = WATERM05_MENU
  ctx.formType = ''      // the outcome picked when the form is shown again with an error
  ctx.formNotes = {}     // the notes typed so far, by outcome
  ctx.noteError = ''     // the outcome whose note is missing
  Object.assign(ctx, extra || {})
  res.render('WaterManagementM05/case/tasks', ctx)
}

// ----- the three outcomes -----
// 1. On Tasks the caseworker picks an outcome; each option reveals its note field (the
//    note is mandatory). 2. A confirmation page shows what will happen and the note.
//    3. Confirm records it. The chosen outcome + note wait in data.waterM05Pending[id].
router.post('/WaterManagementM05/case/outcome-choose', function (req, res) {
  const ctx = waterM05CaseOr(req, res, req.body.id)
  if (!ctx) return
  if (ctx.final) return waterM05GoTasks(res, ctx.c.id)
  const notes = {}
  WATERM05_MENU.forEach(function (k) { notes[k] = req.body['note-' + k] || '' })
  const type = req.body.type
  if (WATERM05_MENU.indexOf(type) === -1) return waterM05RenderTasks(req, res, ctx, { outcomeError: true, formNotes: notes })
  const text = String(notes[type]).trim()
  if (!text) return waterM05RenderTasks(req, res, ctx, { formType: type, formNotes: notes, noteError: type })
  const d = waterM05Session(req)
  d.waterM05Pending = d.waterM05Pending || {}
  d.waterM05Pending[ctx.c.id] = { type: type, note: text }
  req.session.save(function () { res.redirect('/WaterManagementM05/case/outcome?id=' + ctx.c.id) })
})
router.get('/WaterManagementM05/case/outcome', function (req, res) {
  const ctx = waterM05CaseOr(req, res, req.query.id)
  if (!ctx) return
  const pending = (waterM05Session(req).waterM05Pending || {})[ctx.c.id]
  if (ctx.final || !pending) return waterM05GoTasks(res, ctx.c.id)
  ctx.type = pending.type
  ctx.o = WATERM05_OUTCOMES[pending.type]
  ctx.note = pending.note
  res.render('WaterManagementM05/case/outcome', ctx)
})
router.post('/WaterManagementM05/case/outcome', function (req, res) {
  const ctx = waterM05CaseOr(req, res, req.body.id)
  if (!ctx) return
  const d = waterM05Session(req)
  const pending = (d.waterM05Pending || {})[ctx.c.id]
  if (ctx.final || !pending) return waterM05GoTasks(res, ctx.c.id)
  const o = WATERM05_OUTCOMES[pending.type]
  const now = new Date()
  const noteId = String(now.getTime())
  const rec = { ts: now.getTime(), display: waterM05Stamp(now), iso: now.toISOString(), by: waterM05Author(d, ctx.c.sbi), note: pending.note, noteId: noteId }
  d[o.store][ctx.c.id] = rec
  d.waterM05Notes[ctx.c.id] = [{ id: noteId, ts: rec.ts, display: rec.display, iso: rec.iso, reason: o.reason, note: pending.note, by: waterM05Author(d, ctx.c.sbi), kind: o.kind }].concat(d.waterM05Notes[ctx.c.id] || [])
  delete d.waterM05Pending[ctx.c.id]
  d.waterM05Flash = ctx.c.id
  // The kit keeps sessions in files and writes them AFTER the redirect headers have
  // gone out, so the next request could arrive before the outcome is stored. Save
  // first, then redirect.
  req.session.save(function () { waterM05GoTasks(res, ctx.c.id) })
})
router.get('/WaterManagementM05/case/remove', function (req, res) {
  waterM05GoTasks(res, encodeURIComponent(req.query.id || ''))
})


// ----- the other tabs -----
router.get('/WaterManagementM05/case/application', function (req, res) {
  const ctx = waterM05CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementM05/case/application', Object.assign(ctx, require(waterM05AnswersPath).waterApplication(ctx.c)))
})
router.get('/WaterManagementM05/case/timeline', function (req, res) {
  const ctx = waterM05CaseOr(req, res, req.query.id)
  if (!ctx) return
  const c = ctx.c
  // Application received: the case's date at a made-up working-hours time.
  const h = ((c.seed * 2654435761) >>> 0) >>> 9
  const recv = new Date(grassDateVal(c.date))
  recv.setHours(8 + h % 9, (h >>> 4) % 60)
  const titles = { capped: 'Capped value set', 'rejected-duplicate': 'Application rejected as a duplicate', rejected: 'Application rejected', 'withdrawn-duplicate': 'Application withdrawn as a duplicate', returned: 'Application returned to customer', withdrawn: 'Application withdrawn', progressed: 'Application progressed', note: 'Note added', contacted: 'Customer contacted' }
  const events = ctx.notes.map(function (n) {
    return { title: titles[n.kind] || 'Note added', by: n.by, ts: n.ts, display: n.display, iso: n.iso, noteId: n.id }
  })
  // Progressed in bulk by Progress list (no note).
  if (ctx.outcome && ctx.outcome.type === 'progress' && !ctx.outcome.noteId) {
    events.push({ title: 'Application progressed', by: ctx.outcome.by, ts: ctx.outcome.ts, display: ctx.outcome.display, iso: ctx.outcome.iso })
  }
  if (ctx.seededWithdrawn) {
    // Withdrawn by the applicant a few days after it was received (made up from the ID).
    const w = new Date(recv.getTime() + (3 + (h >>> 3) % 20) * 86400000)
    w.setHours(9 + (h >>> 7) % 8, (h >>> 11) % 60)
    events.push({ title: 'Application withdrawn', by: 'the applicant', ts: w.getTime(), display: waterM05Stamp(w), iso: w.toISOString() })
  }
  events.push({ title: 'Application received', by: 'the applicant', ts: recv.getTime(), display: waterM05Stamp(recv), iso: recv.toISOString() })
  events.sort(function (a, b) { return b.ts - a.ts })
  ctx.events = events
  res.render('WaterManagementM05/case/timeline', ctx)
})
router.get('/WaterManagementM05/case/notes', function (req, res) {
  const ctx = waterM05CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementM05/case/notes', ctx)
})
router.get('/WaterManagementM05/case/add-note', function (req, res) {
  const ctx = waterM05CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementM05/case/add-note', ctx)
})
router.post('/WaterManagementM05/case/add-note', function (req, res) {
  const ctx = waterM05CaseOr(req, res, req.body.id)
  if (!ctx) return
  const text = String(req.body.noteText || '').trim()
  if (!text) {
    ctx.error = 'Enter a note'
    return res.render('WaterManagementM05/case/add-note', ctx)
  }
  const d = waterM05Session(req)
  const now = new Date()
  d.waterM05Notes[ctx.c.id] = [{ id: String(now.getTime()), ts: now.getTime(), display: waterM05Stamp(now), iso: now.toISOString(), reason: 'Note added', note: text, by: waterM05Author(d, ctx.c.sbi), kind: 'note' }].concat(d.waterM05Notes[ctx.c.id] || [])
  req.session.save(function () { res.redirect('/WaterManagementM05/case/notes?id=' + ctx.c.id) })
})

// ===== Water management Modelling 0.6 (a copy of Modelling 0.5 with a vertical score line and no case table on Model the list; own routes, views, data and session keys) =====
// ============================================================
// Water management — caselist (200 cases, no paging, no assignment, three tabs).
// Search on Case ID or SBI. Cases are ranked by score (highest first, earliest
// application wins a tie); Cumulative value is the running total of Grant value down
// that ranking, so it stays fixed to each case when the table is re-sorted or
// searched. Data: data/water-management-cases.js.
// ============================================================
const waterM06CasesPath = path.join(__dirname, 'data', 'water-management-m06-cases.js')
// Three tabs over the same 200 cases (?tab=):
//   dedupe  (default) - applications on an SBI that has more than one case, grouped by
//                       SBI, no cumulative value; these open as cases (duplicate check)
//   ranking           - ranked by score with Cumulative value, the budget line and the
//                       Progress list button
//   all               - full case list, Grasslands columns (no assignment, so no Select
//                       or Assignee): ID, Business, SBI, Submitted, Value (£K), Stage, Status
// Statuses: Application received; the five decisions a caseworker can make (Withdrawn, Withdrawn as
// duplicate, Rejected, Rejected as duplicate, Returned to customer); Withdrawn can also come from the data
// file; Progressed (session, only via the bulk Progress list: it is no longer a case decision).
// The budgeting panel above the tabs is client-side (see the template).
const WATERM06_TABS = ['dedupe', 'ranking', 'all']
const WATERM06_SORT_KEYS = {
  dedupe: ['id', 'sbi', 'score', 'value', 'date', 'status'],
  ranking: ['id', 'sbi', 'score', 'value', 'cumulative', 'date'],
  all: ['id', 'business', 'sbi', 'date', 'value', 'stage', 'status']
}
const WATERM06_STATUS_TAG = { 'Application received': 'grey', 'Progressed': 'green', 'Withdrawn': 'orange', 'Withdrawn as duplicate': 'orange', 'Rejected': 'red', 'Rejected as duplicate': 'red', 'Returned to customer': 'blue' }
// Ranking order: Application received first (the only ones that count towards the cumulative value
// and can be promoted), then the rest by status, each group by score. Scores are never changed by an outcome.
const WATERM06_STATUS_ORDER = ['Application received', 'Progressed', 'Returned to customer', 'Rejected as duplicate', 'Rejected', 'Withdrawn as duplicate', 'Withdrawn']
// Cap on the total grant value claimable by one SBI across all its applications.
const WATERM06_SBI_CAP = 300000
const WATERM06_DEFAULT_BUDGET = 5000000

// The application window. Open (the start): only the 45 applications marked early: true in the data file. Closed (the
// footer link): every application, including the late one. Case and issue states carry over from open to closed; the
// one exception is in waterM06CloseWindow. res.locals.waterM06Scenario ('early' / 'current') tells the templates which
// data is showing (footer text and the saved modelling settings).
function waterM06WindowClosed (req) {
  return !!(req.session && req.session.data && req.session.data.waterM06Window === 'closed')
}
function waterM06ScenarioCases (req) {
  const cases = require(waterM06CasesPath).cases
  return waterM06WindowClosed(req) ? cases : cases.filter(function (c) { return c.early })
}
// Closing the window brings in new applications. A Resolved issue that gets a new one goes back to In progress with
// the same assignee. Everything else (including the notes on the earlier cases) stays as it was.
function waterM06CloseWindow (req) {
  if (waterM06WindowClosed(req)) return
  const d = waterM06Session(req)
  const added = require(waterM06CasesPath).cases.filter(function (c) { return !c.early })
  added.forEach(function (c) {
    if (d.waterM06IssueState[c.sbi] === 'complete') d.waterM06IssueState[c.sbi] = 'open'
  })
  d.waterM06Window = 'closed'
}
// Three score line designs share this journey: ?variant=a|b|c (the index page links) is remembered for the session.
// Once one is chosen, delete the other two includes/_score-line-* pairs and this switch.
router.use('/WaterManagementM06', function (req, res, next) {
  const asked = String(req.query.variant || '')
  if (/^[abc]$/.test(asked) && req.session && req.session.data) req.session.data.waterM06Variant = asked
  res.locals.waterM06Variant = (req.session && req.session.data && req.session.data.waterM06Variant) || 'a'
  res.locals.waterM06Scenario = waterM06WindowClosed(req) ? 'current' : 'early'
  next()
})
router.get('/WaterManagementM06/window-closed', function (req, res) {
  waterM06CloseWindow(req)
  // Stay on the start page or a list tab.
  const from = String(req.get('referer') || '')
  const to = /\/WaterManagementM06\/start/.test(from) ? 'start' : 'caselist?tab=' + (/tab=all/.test(from) ? 'all' : (/tab=ranking/.test(from) ? 'ranking' : 'dedupe'))
  req.session.save(function () { res.redirect('/WaterManagementM06/' + to) })
})
function waterM06Maps (req) {
  const d = (req.session && req.session.data) || {}
  return { rejectedDup: d.waterM06Rejected || {}, rejected: d.waterM06Removed || {}, withdrawnDup: d.waterM06WithdrawnDup || {}, withdrawn: d.waterM06Withdrawn || {}, returned: d.waterM06Returned || {}, progressed: d.waterM06Progressed || {} }
}
function waterM06StatusOf (c, maps) {
  if (maps.rejectedDup[c.id]) return 'Rejected as duplicate'
  if (maps.rejected[c.id]) return 'Rejected'
  if (maps.returned[c.id]) return 'Returned to customer'
  if (maps.withdrawnDup[c.id]) return 'Withdrawn as duplicate'
  if (c.status === 'Withdrawn' || maps.withdrawn[c.id]) return 'Withdrawn'
  if (maps.progressed[c.id]) return 'Progressed'
  return 'Application received'
}
// Whether a ranked row belongs on Model the list: anything not withdrawn or rejected.
function waterM06InModel (r) {
  return !/^(Withdrawn|Rejected)/.test(r.status)
}
// Every case, ranked: live applications (not rejected, withdrawn or returned) first by score
// (highest first, earliest date breaks a tie), then the ones out of the running.
// Cumulative value only counts live applications. Also the score tiers the budget
// panel needs (a tier is funded only if every case at that score fits).
function waterM06Ranked (req) {
  delete require.cache[require.resolve(waterM06CasesPath)]
  delete require.cache[require.resolve(waterM06AnswersPath)]
  const answers = require(waterM06AnswersPath)
  const maps = waterM06Maps(req)
  // A late application (closedOnly) only exists once the application window has closed.
  const windowClosed = !!(req.session && req.session.data && req.session.data.waterM06Window === 'closed')
  const cases = waterM06ScenarioCases(req).filter(function (c) { return !c.closedOnly || windowClosed })
  const sbiCount = {}
  cases.forEach(function (c) { sbiCount[c.sbi] = (sbiCount[c.sbi] || 0) + 1 })
  // Capping: the applications for one SBI can only add up to the cap (cumulatively, best score
  // first, earliest date breaking a tie). Applications still in play or already progressed take
  // part, so a capped value stays put once the list is progressed. Value is kept; the capped
  // value is what ranking and cumulative value use.
  const capped = {}
  const used = {}
  cases.filter(function (c) { const s = waterM06StatusOf(c, maps); return s === 'Application received' || s === 'Progressed' })
    .sort(function (a, b) { return (b.score - a.score) || (grassDateVal(a.date) - grassDateVal(b.date)) || (a.id < b.id ? -1 : 1) })
    .forEach(function (c) {
      const room = Math.max(0, WATERM06_SBI_CAP - (used[c.sbi] || 0))
      capped[c.id] = Math.min(c.value, room)
      used[c.sbi] = (used[c.sbi] || 0) + capped[c.id]
    })
  const effValue = function (c) { return capped[c.id] === undefined ? c.value : capped[c.id] }
  const rows = cases.map(function (c) {
    const status = waterM06StatusOf(c, maps)
    const live = status === 'Application received'
    return Object.assign({}, c, {
      dateVal: grassDateVal(c.date), status: status, tag: WATERM06_STATUS_TAG[status], live: live,
      removed: status === 'Rejected' || status === 'Rejected as duplicate', multi: sbiCount[c.sbi] > 1,
      value: effValue(c), originalValue: c.value, originalDisplay: wdGbp(c.value), capped: effValue(c) !== c.value,
      valueDisplay: wdGbp(effValue(c)), valueK: (effValue(c) / 1000).toFixed(1),
      stage: status === 'Progressed' ? 'Agreement' : (live ? 'Application' : '—')
    })
  })
  rows.sort(function (a, b) { return (WATERM06_STATUS_ORDER.indexOf(a.status) - WATERM06_STATUS_ORDER.indexOf(b.status)) || (b.score - a.score) || (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1) })
  let running = 0
  const tiers = []
  rows.forEach(function (r, i) {
    r.rank = i + 1
    if (!r.live) { r.cumulative = null; r.cumulativeDisplay = '–'; return }
    running += r.value
    r.cumulative = running
    r.cumulativeDisplay = wdGbp(running)
    const t = tiers[tiers.length - 1]
    if (t && t.score === r.score) { t.count++; t.cumulative = running } else tiers.push({ score: r.score, count: 1, cumulative: running })
  })
  return { rows: rows, tiers: tiers, answers: answers }
}
// What "within the budget" means for a budget: every live application at or above the
// lowest score whose whole tier fits.
// Attrition %: the number of cases that fit the budget (whole score groups) is increased by
// the attrition % (25% -> about a quarter more cases), then rounded to the nearest whole
// score group, so the line moves down. Alternatively a pass score can be set directly, which
// gives the same result as the attrition % that reaches it (the implied attrition).
// Never a split group; never fewer cases than the budget fits; never more than maxAttrition % extra.
// 0.6b and 0.6c let any score be used; 0.6a keeps to the budget line and 100% extra cases.
function waterM06MaxAttrition (req) {
  return req.session && req.session.data && /^[bc]$/.test(req.session.data.waterM06Variant) ? Infinity : 100
}
function waterM06WithinBudget (base, budget, attrition, pass, maxAttrition) {
  attrition = attrition || 0
  const tiers = base.tiers
  let k0 = 0
  while (k0 < tiers.length && tiers[k0].cumulative <= budget) k0++
  const cc = []
  tiers.reduce(function (n, t, idx) { n += t.count; cc[idx] = n; return n }, 0)
  const baseCount = k0 ? cc[k0 - 1] : 0
  let k = k0
  if ((baseCount || maxAttrition === Infinity) && pass !== null && pass !== undefined) {
    // cases at or above the pass score
    let idx = -1
    tiers.forEach(function (t, n) { if (t.score >= pass) idx = n })
    // No attrition limit means 0.6b or 0.6c, where any score can be used.
    k = maxAttrition === Infinity && idx >= 0 ? idx + 1 : Math.max(k0, idx + 1)
  } else if (attrition && baseCount) {
    const target = baseCount * (1 + attrition / 100)
    let best = k0
    let bestDiff = Math.abs(baseCount - target)
    for (let t = k0; t < tiers.length; t++) {
      const diff = Math.abs(cc[t] - target)
      if (diff <= bestDiff) { best = t + 1; bestDiff = diff }
      if (cc[t] > target) break
    }
    k = best
  }
  while (k > k0 && baseCount && (cc[k - 1] / baseCount - 1) * 100 > maxAttrition) k--
  const impliedAttrition = baseCount && k ? Math.max(0, Math.round((cc[k - 1] / baseCount - 1) * 100)) : 0
  const minScore = k ? tiers[k - 1].score : null
  const within = minScore === null ? [] : base.rows.filter(function (r) { return r.live && r.score >= minScore })
  const allocated = k ? tiers[k - 1].cumulative : 0
  return {
    budget: budget, attrition: impliedAttrition, baseCount: baseCount, target: Math.round(baseCount * (1 + impliedAttrition / 100)),
    minScore: minScore, withinCount: within.length, allocated: allocated, unspent: budget - allocated,
    toProgress: within.filter(function (r) { return r.status === 'Application received' })
  }
}
function waterM06PassParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? null : n
}
function waterM06AttritionParam (v, maxAttrition) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? 0 : Math.min(maxAttrition, n)
}
function waterM06BudgetParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? WATERM06_DEFAULT_BUDGET : n
}
// Issues for Clean the list: one per SBI with more than one application. Four states: Not started; In progress (the Set to In progress button on the issue); Contacted customer (Contact customer button); Completed (Completed button).
// Re-open checks on a Completed issue puts it back to In progress.
function waterM06Issues (req, base) {
  const d = (req.session && req.session.data) || {}
  const st = d.waterM06IssueState || {}
  const issueMap = {}
  base.rows.forEach(function (r) { if (r.multi) (issueMap[r.sbi] = issueMap[r.sbi] || []).push(r) })
  return Object.keys(issueMap).sort().map(function (sbi) {
    const rs = issueMap[sbi]
    // Value of the applications still open: withdrawn and rejected (incl. as duplicate) cases are left out
    const liveValue = rs.filter(function (r) { return !/^(Withdrawn|Rejected)/.test(r.status) }).reduce(function (n, r) { return n + r.originalValue }, 0)
    // e.g. '2 withdrawn, 1 rejected', shown after the number of applications
    const outNote = ['Withdrawn', 'Rejected'].map(function (word) {
      const n = rs.filter(function (r) { return r.status.indexOf(word) === 0 }).length
      return n ? n + ' ' + word.toLowerCase() : ''
    }).filter(Boolean).join(', ')
    return { sbi: sbi, business: base.answers.waterBusinessName(rs[0]), who: (d.waterM06Who || {})[sbi] || '', count: rs.length, outNote: outNote, valueDisplay: wdGbp(liveValue), state: st[sbi] === 'complete' ? 'done' : (st[sbi] === 'contacted' ? 'contacted' : (st[sbi] === 'open' ? 'started' : 'new')) }
  })
}
// Window closed scenario: the cleaning from the window-open state is done (duplicates rejected, issues
// owned and completed) and only the late application on SBI 613048257 is left open. Switching back to
// Window open takes the seeded work out again so that state starts with three open issues.
const WATERM06_SEED = {
  rejected: { '300245': '301489', '301085': '301489', '300348': '301305', '300819': '301483' },
  who: { '244666513': 'M Walker', '824231248': 'R Singh', '613048257': 'A Jones' },
  state: { '244666513': 'complete', '824231248': 'complete', '613048257': 'open' }
}
function waterM06SeedWindow (req, state) {
  const d = waterM06Session(req)
  const cases = require(waterM06CasesPath).cases
  const idOf = function (seed) { const c = cases.filter(function (x) { return String(x.seed) === seed })[0]; return c ? c.id : null }
  if (state === 'closed' && !d.waterM06ClosedSeeded) {
    const now = new Date()
    d.waterM06ClosedSeeded = true
    Object.keys(WATERM06_SEED.rejected).forEach(function (seed) {
      const id = idOf(seed)
      if (!id || d.waterM06Removed[id]) return
      const sbi = cases.filter(function (c) { return c.id === id })[0].sbi
      const by = (d.waterM06Who || {})[sbi] || WATERM06_SEED.who[sbi] || WATERM06_USER
      const note = 'Duplicate of ' + idOf(WATERM06_SEED.rejected[seed]) + ' found while cleaning the list.'
      d.waterM06Removed[id] = { ts: now.getTime(), display: waterM06Stamp(now), iso: now.toISOString(), by: by, note: note, noteId: 'seed' + id }
      d.waterM06Notes[id] = [{ id: 'seed' + id, ts: now.getTime(), display: waterM06Stamp(now), iso: now.toISOString(), reason: 'Application rejected', note: note, by: by, kind: 'rejected' }].concat(d.waterM06Notes[id] || [])
    })
    d.waterM06Who = d.waterM06Who || {}
    Object.keys(WATERM06_SEED.who).forEach(function (sbi) { if (!d.waterM06Who[sbi]) d.waterM06Who[sbi] = WATERM06_SEED.who[sbi] })
    Object.keys(WATERM06_SEED.state).forEach(function (sbi) { if (!d.waterM06IssueState[sbi]) d.waterM06IssueState[sbi] = WATERM06_SEED.state[sbi] })
  } else if (state === 'open' && d.waterM06ClosedSeeded) {
    d.waterM06ClosedSeeded = false
    Object.keys(WATERM06_SEED.rejected).forEach(function (seed) {
      const id = idOf(seed)
      if (!id) return
      delete d.waterM06Removed[id]; delete d.waterM06Notes[id]
    })
    Object.keys(WATERM06_SEED.who).forEach(function (sbi) { delete (d.waterM06Who || {})[sbi] })
    Object.keys(WATERM06_SEED.state).forEach(function (sbi) {
      delete d.waterM06IssueState[sbi]
      // Contact notes on the issue's cases go with its state.
      cases.filter(function (c) { return c.sbi === sbi }).forEach(function (c) {
        if ((d.waterM06Notes || {})[c.id]) d.waterM06Notes[c.id] = d.waterM06Notes[c.id].filter(function (n) { return n.kind !== 'contacted' })
      })
    })
  }
}
function waterM06View (req) {
  const d = req.session && req.session.data
  if (d) delete d.waterM06Flash // opening the list means a removal banner has gone
  if (d && (req.query.window === 'open' || req.query.window === 'closed')) {
    d.waterM06Window = req.query.window
    req.res.locals.waterM06Scenario = req.query.window === 'closed' ? 'current' : 'early'
    waterM06SeedWindow(req, req.query.window)
  }
  const tab = WATERM06_TABS.indexOf(req.query.tab) === -1 ? 'dedupe' : req.query.tab
  const base = waterM06Ranked(req)
  let rows = base.rows.slice()
  if (tab === 'dedupe') rows = rows.filter(function (r) { return r.multi })
  // Withdrawn and rejected cases are not part of the modelled list; All cases still has every one.
  if (tab === 'ranking') rows = rows.filter(waterM06InModel)
  if (tab === 'all') rows.forEach(function (r) { r.business = base.answers.waterBusinessName(r) })
  const search = (req.query.searchWater !== undefined ? req.query.searchWater : '').toString()
  const term = search.trim().toLowerCase()
  if (term) rows = rows.filter(function (r) { return r.id.toLowerCase().indexOf(term) !== -1 || r.sbi.indexOf(term) !== -1 })
  // Default orders: ranking = the ranking itself, dedupe = grouped by SBI, all = by date, most recent first.
  const keys = WATERM06_SORT_KEYS[tab]
  const defaultSort = tab === 'ranking' ? 'rank' : (tab === 'dedupe' ? 'sbi' : 'date')
  const sort = keys.indexOf(req.query.sort) === -1 ? defaultSort : req.query.sort
  const dir = req.query.dir === 'desc' || (tab === 'all' && keys.indexOf(req.query.sort) === -1) ? 'desc' : 'asc'
  if (sort !== 'rank') {
    const f = dir === 'desc' ? -1 : 1
    const val = function (r) {
      if (sort === 'date') return r.dateVal
      if (sort === 'value') return r.originalValue
      if (sort === 'cumulative') return r.cumulative === null ? Infinity : r.cumulative
      if (sort === 'business') return String(r.business).toLowerCase()
      return r[sort]
    }
    rows.sort(function (a, b) {
      const av = val(a); const bv = val(b)
      const c = av < bv ? -1 : av > bv ? 1 : 0
      // within a group (e.g. one SBI) show the best score first
      return c * f || (b.score - a.score) || (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1)
    })
  }
  const flash = d && d.waterM06ListFlash
  if (d) delete d.waterM06ListFlash
  // The state of the application window: 'open' (inputs can change, the list cannot be progressed)
  // or 'closed' (the modelled list can be progressed). Set from the index links, then remembered.
  const windowState = (d && d.waterM06Window) || 'open'
  // SBIs where capping has occurred (the applications add up to more than the cap).
  const bySbi = {}
  base.rows.forEach(function (r) { if (r.live) (bySbi[r.sbi] = bySbi[r.sbi] || []).push(r) })
  const cappedSbis = []
  const capSeen = {}
  base.rows.forEach(function (r) {
    if (!r.capped || capSeen[r.sbi]) return
    capSeen[r.sbi] = true
    const rs = base.rows.filter(function (x) { return x.sbi === r.sbi && (x.live || x.status === 'Progressed') })
    cappedSbis.push({
      sbi: r.sbi, business: base.answers.waterBusinessName(r), count: rs.length,
      cappedCount: rs.filter(function (x) { return x.capped }).length,
      totalDisplay: wdGbp(rs.reduce(function (t, x) { return t + x.originalValue }, 0)),
      cappedTotalDisplay: wdGbp(rs.reduce(function (t, x) { return t + x.value }, 0))
    })
  })
  cappedSbis.sort(function (a, b) { return a.sbi < b.sbi ? -1 : 1 })
  // "Cleaning finished" is recorded once from Clean the list; the success banner shows once on Scoring and ranking.
  const cleaning = (d && d.waterM06CleaningFinished) || null
  const cleanFlash = !!(d && d.waterM06CleanFlash)
  if (d && tab === 'ranking') delete d.waterM06CleanFlash
  // Readiness summary inputs: scores of applications still awaiting a decision, and SBIs with more than one of them.
  const liveScores = base.rows.filter(function (r) { return r.status === 'Application received' }).map(function (r) { return r.score })
  const multiSbis = []
  Object.keys(bySbi).forEach(function (sbi) { if (bySbi[sbi].length > 1) multiSbis.push(bySbi[sbi].map(function (r) { return r.score })) })
  // SBIs with more than one application, for the "Review a single SBI" autocomplete on Clean the list.
  const sbiOptions = []
  const seenOpt = {}
  base.rows.forEach(function (r) {
    if (!r.multi || seenOpt[r.sbi]) return
    seenOpt[r.sbi] = true
    sbiOptions.push({ sbi: r.sbi, business: base.answers.waterBusinessName(r) })
  })
  sbiOptions.sort(function (x, y) { return x.sbi < y.sbi ? -1 : 1 })
  // Every SBI on the list, for the search autocomplete on Model the list.
  const allSbiOptions = []
  const seenAll = {}
  base.rows.filter(waterM06InModel).forEach(function (r) {
    if (seenAll[r.sbi]) return
    seenAll[r.sbi] = true
    allSbiOptions.push({ sbi: r.sbi, business: base.answers.waterBusinessName(r) })
  })
  allSbiOptions.sort(function (x, y) { return x.sbi < y.sbi ? -1 : 1 })
  // All cases search suggestions: every Case ID, then every SBI once.
  const caseOptions = tab !== 'all' ? [] : base.rows.map(function (r) { return { value: r.id, business: base.answers.waterBusinessName(r) } })
    .concat(base.rows.filter(function (r, n) { return base.rows.findIndex(function (x) { return x.sbi === r.sbi }) === n }).map(function (r) { return { value: r.sbi, business: base.answers.waterBusinessName(r) } }))
  const issues = waterM06Issues(req, base)
  const issuesDone = issues.filter(function (j) { return j.state === 'done' }).length
  return { caseOptions: caseOptions, issues: issues, issuesDone: issuesDone, sbiOptions: sbiOptions, cleaning: cleaning, cleanFlash: cleanFlash, liveScores: liveScores, multiSbis: multiSbis, openIssues: issues.length - issuesDone, allSbiOptions: allSbiOptions, cappedSbis: cappedSbis, windowState: windowState, cap: WATERM06_SBI_CAP, capDisplay: wdGbp(WATERM06_SBI_CAP), tab: tab, rows: rows, total: rows.length, sort: sort, dir: dir, search: search, tiers: base.tiers, defaultBudget: WATERM06_DEFAULT_BUDGET, flash: flash || null }
}
// An issue: the applications on one SBI. A Completed issue is read only, with Re-open checks.
function waterM06IssueRows (base, sbi) {
  return base.rows.filter(function (r) { return r.sbi === sbi && r.multi }).sort(function (a, b) { return (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1) })
}
// Who owns an issue: one of four caseworkers, or blank. Set from the Assign screen.
const WATERM06_WHO = ['A Jones', 'M Walker', 'R Singh', 'T Okafor']
// Assign screen (same pattern as Grasslands): tick issues on Clean the list, choose Assign, pick a caseworker.
function waterM06SelectedSbis (req) {
  const v = req.query.sbi
  return (Array.isArray(v) ? v : (v ? [v] : [])).map(String).filter(function (x) { return /^[0-9]+$/.test(x) })
}
router.get('/WaterManagementM06/issue-assign', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const ids = waterM06SelectedSbis(req)
  const picked = waterM06Issues(req, waterM06Ranked(req)).filter(function (j) { return ids.indexOf(j.sbi) !== -1 })
  const selected = picked.map(function (j) {
    return Object.assign({}, j, { removeIds: picked.filter(function (o) { return o.sbi !== j.sbi }).map(function (o) { return o.sbi }) })
  })
  res.render('WaterManagementM06/assign', { openIssues: waterM06Issues(req, waterM06Ranked(req)).filter(function (j) { return j.state !== 'done' }).length, selected: selected, caseworkers: WATERM06_WHO, anyAssigned: selected.some(function (j) { return j.who }) })
})
router.get('/WaterManagementM06/issue-assign-confirm', function (req, res) {
  const d = req.session.data
  d.waterM06Who = d.waterM06Who || {}
  const who = String(req.query.assignee || '')
  if (WATERM06_WHO.indexOf(who) !== -1) {
    waterM06SelectedSbis(req).forEach(function (sbi) { d.waterM06Who[sbi] = who })
  }
  req.session.save(function () { res.redirect('/WaterManagementM06/caselist?tab=dedupe') })
})
// Compare every application on one SBI side by side (opens in a new tab from the issue).
router.get('/WaterManagementM06/compare', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterM06Ranked(req)
  const rows = waterM06IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementM06/caselist?tab=dedupe')
  const compare = require('./data/water-compare.js').buildCompare(rows, require(waterM06AnswersPath).waterApplication)
  res.render('WaterManagementM06/compare', { sbi: sbi, business: base.answers.waterBusinessName(rows[0]), compare: compare })
})
// Download the same comparison as a CSV: one row per question, one column per application.
router.get('/WaterManagementM06/compare.csv', function (req, res) {
  const sbi = String(req.query.sbi || '')
  const base = waterM06Ranked(req)
  const rows = waterM06IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementM06/caselist?tab=dedupe')
  const compare = require('./data/water-compare.js').buildCompare(rows, require(waterM06AnswersPath).waterApplication)
  const clean = function (v) {
    if (v === null || v === undefined) return 'Not asked'
    return String(v).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&middot;/g, '-').replace(/&nbsp;/g, ' ').replace(/&pound;/g, '£').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').trim()
  }
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Section', 'Question'].concat(compare.cases.map(function (c) { return 'Case ' + c.id })).map(q).join(',')]
  compare.sections.forEach(function (sec) {
    sec.rows.forEach(function (r) { lines.push([sec.title, r.label].concat(r.values.map(clean)).map(q).join(',')) })
  })
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="compare-sbi-' + sbi + '.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.get('/WaterManagementM06/issue', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterM06Ranked(req)
  const rows = waterM06IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementM06/caselist?tab=dedupe')
  const d = waterM06Session(req)
  // What each application is asking to build, from its application data (shown in the issue table).
  const waterApp = require(waterM06AnswersPath).waterApplication
  rows.forEach(function (r) {
    const app = waterApp(r)
    const resType = app.items.chosen.filter(function (x) { return /reservoir/i.test(x) })[0]
    r.reservoir = app.items.reservoir ? (resType || 'Reservoir') + ', ' + app.items.reservoir : ''
    r.tank = app.items.tank || ''
    r.pipework = app.items.main || ''
    r.sources = (app.waterSources || []).join(', ')
    r.loc = app.loc
  })
  // Capping issue: the open applications on this SBI (not withdrawn or rejected) add up to more than the £300K cap
  const openTotal = rows.filter(function (r) { return !/^(Withdrawn|Rejected)/.test(r.status) }).reduce(function (n, r) { return n + r.originalValue }, 0)
  res.render('WaterManagementM06/issue', { view: { tiers: base.tiers, defaultBudget: WATERM06_DEFAULT_BUDGET }, openIssues: waterM06Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, capping: openTotal > WATERM06_SBI_CAP, openTotalDisplay: wdGbp(openTotal), capDisplay: wdGbp(WATERM06_SBI_CAP), sbi: sbi, business: base.answers.waterBusinessName(rows[0]), started: d.waterM06IssueState[sbi] === 'open', rows: rows, complete: d.waterM06IssueState[sbi] === 'complete', contacted: d.waterM06IssueState[sbi] === 'contacted', who: (d.waterM06Who || {})[sbi] || '' })
})
// Set to In progress: Not started -> In progress. Only then are Contact customer and Completed offered.
router.post('/WaterManagementM06/issue-start', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterM06Session(req)
  if (waterM06IssueRows(waterM06Ranked(req), sbi).length && !d.waterM06IssueState[sbi]) d.waterM06IssueState[sbi] = 'open'
  req.session.save(function () { res.redirect('/WaterManagementM06/issue?sbi=' + encodeURIComponent(sbi)) })
})
// Contact customer: the caseworker has already written to the customer in the CRM. A page asks for the CRM ID
// (mandatory) and a note (optional). Confirm moves the issue to Contacted customer and adds them as a case note to
// every case on the SBI. The note itself is not shown on the issue screens.
function waterM06RenderContact (req, res, sbi, extra) {
  const base = waterM06Ranked(req)
  const rows = waterM06IssueRows(base, sbi)
  res.render('WaterManagementM06/issue-contact', Object.assign({ openIssues: waterM06Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, sbi: sbi, business: base.answers.waterBusinessName(rows[0]), count: rows.length, crmId: '', contactNote: '', error: '' }, extra || {}))
}
router.get('/WaterManagementM06/issue-contact', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const d = waterM06Session(req)
  if (!waterM06IssueRows(waterM06Ranked(req), sbi).length) return res.redirect('/WaterManagementM06/caselist?tab=dedupe')
  if (d.waterM06IssueState[sbi] !== 'open') return res.redirect('/WaterManagementM06/issue?sbi=' + encodeURIComponent(sbi))
  waterM06RenderContact(req, res, sbi)
})
router.post('/WaterManagementM06/issue-contact', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterM06Session(req)
  const rows = waterM06IssueRows(waterM06Ranked(req), sbi)
  const back = '/WaterManagementM06/issue?sbi=' + encodeURIComponent(sbi)
  if (!rows.length || d.waterM06IssueState[sbi] !== 'open') return res.redirect(back)
  const crmId = String(req.body.crmId || '').trim().slice(0, 40)
  const contactNote = String(req.body.contactNote || '').replace(/\r\n/g, '\n').trim()
  if (!crmId) return waterM06RenderContact(req, res, sbi, { contactNote: contactNote, error: 'Enter the CRM ID' })
  const now = new Date()
  const rec = { id: String(now.getTime()), ts: now.getTime(), display: waterM06Stamp(now), iso: now.toISOString(), reason: 'Customer contacted', note: 'CRM ID: ' + crmId + (contactNote ? '\n\n' + contactNote : ''), by: waterM06Author(d, sbi), kind: 'contacted' }
  rows.forEach(function (row) { d.waterM06Notes[row.id] = [Object.assign({}, rec)].concat(d.waterM06Notes[row.id] || []) })
  d.waterM06IssueState[sbi] = 'contacted'
  req.session.save(function () { res.redirect(back) })
})
// Completed: always asks first, whatever state the issue is in.
router.get('/WaterManagementM06/issue-complete', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterM06Ranked(req)
  const rows = waterM06IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementM06/caselist?tab=dedupe')
  const d = waterM06Session(req)
  if (d.waterM06IssueState[sbi] === 'complete') return res.redirect('/WaterManagementM06/issue?sbi=' + sbi)
  res.render('WaterManagementM06/issue-complete', { openIssues: waterM06Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, sbi: sbi, business: base.answers.waterBusinessName(rows[0]) })
})
router.post('/WaterManagementM06/issue-complete', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterM06Session(req)
  if (waterM06IssueRows(waterM06Ranked(req), sbi).length) d.waterM06IssueState[sbi] = 'complete'
  req.session.save(function () { res.redirect('/WaterManagementM06/caselist?tab=dedupe') })
})
// Re-open checks: back to In progress, no confirmation.
router.post('/WaterManagementM06/issue-reopen', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterM06Session(req)
  if (d.waterM06IssueState[sbi] === 'complete') d.waterM06IssueState[sbi] = 'open'
  req.session.save(function () { res.redirect('/WaterManagementM06/issue?sbi=' + encodeURIComponent(sbi)) })
})
// Start page for the Water grant: budget stats and bar, the number of cleaning issues, a link to the tabbed page.
router.get('/WaterManagementM06/start', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const view = waterM06View(req)
  const counts = { new: 0, started: 0, contacted: 0, done: 0 }
  view.issues.forEach(function (j) { counts[j.state] = (counts[j.state] || 0) + 1 })
  res.render('WaterManagementM06/start', { view: view, counts: counts })
})
router.get('/WaterManagementM06/caselist', function (req, res) {
  res.set('Cache-Control', 'no-store')
  res.render('WaterManagementM06/caselist', { view: waterM06View(req) })
})

// Progress list: moves every application currently within the budget (the budget the
// caseworker has set on the page) to Progressed. Confirmation page first.
// Download the modelled list as a CSV: every case in ranking order with the budget line the page is
// showing (budget, attrition and pass score come from the page, as they do for Progress list).
router.get('/WaterManagementM06/ranking.csv', function (req, res) {
  const base = waterM06Ranked(req)
  const plan = waterM06WithinBudget(base, waterM06BudgetParam(req.query.budget), waterM06AttritionParam(req.query.attrition, waterM06MaxAttrition(req)), waterM06PassParam(req.query.pass), waterM06MaxAttrition(req))
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Rank', 'Case ID', 'SBI', 'Score (%)', 'Grant value', 'Capped value', 'Cumulative value', 'Date', 'Status', 'Within the budget line'].map(q).join(',')]
  base.rows.filter(waterM06InModel).forEach(function (r) {
    const inLine = r.live && plan.minScore !== null && r.score >= plan.minScore
    lines.push([r.rank, r.id, r.sbi, r.score, r.originalValue, r.capped ? r.value : '', r.cumulative === null ? '' : r.cumulative, r.date, r.status, r.live ? (inLine ? 'Yes' : 'No') : ''].map(q).join(','))
  })
  lines.push('')
  lines.push([q('Total budget'), q(plan.budget), q('Allocated'), q(plan.allocated), q('Minimum score'), q(plan.minScore === null ? '' : plan.minScore)].join(','))
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="scoring-and-ranking.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.get('/WaterManagementM06/progress-list', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const plan = waterM06WithinBudget(waterM06Ranked(req), waterM06BudgetParam(req.query.budget), waterM06AttritionParam(req.query.attrition, waterM06MaxAttrition(req)), waterM06PassParam(req.query.pass), waterM06MaxAttrition(req))
  const issues = waterM06Issues(req, waterM06Ranked(req))
  const open = issues.filter(function (j) { return j.state !== 'done' })
  res.render('WaterManagementM06/progress-list', { openIssues: open.length, totalIssues: issues.length, plan: plan, budgetDisplay: wdGbp(plan.budget), allocatedDisplay: wdGbp(plan.allocated), unspentDisplay: wdGbp(Math.abs(plan.unspent)) })
})
// CSV of the applications the confirmation page is about to progress (same budget, attrition, pass and minimum score).
router.get('/WaterManagementM06/progress-list.csv', function (req, res) {
  const base = waterM06Ranked(req)
  const plan = waterM06WithinBudget(base, waterM06BudgetParam(req.query.budget), waterM06AttritionParam(req.query.attrition, waterM06MaxAttrition(req)), waterM06PassParam(req.query.pass), waterM06MaxAttrition(req))
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Rank', 'Case ID', 'SBI', 'Business', 'Score (%)', 'Value (GBP)', 'Capped value (GBP)', 'Cumulative value (GBP)', 'Date', 'Reservoir', 'Water storage tank', 'Distribution main', 'Total item cost (GBP)', 'Items'].join(',')]
  plan.toProgress.forEach(function (r) {
    const it = base.answers.waterApplication(r).items
    lines.push([r.rank, r.id, r.sbi, q(base.answers.waterBusinessName(r)), r.score, r.originalValue, r.capped ? r.value : '', r.cumulative, q(r.date), q(it.reservoir || ''), q(it.tank || ''), q(it.main || ''), it.rawTotal, q((it.lines || []).join(';\n'))].join(','))
  })
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="applications-to-progress.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.post('/WaterManagementM06/progress-list', function (req, res) {
  const plan = waterM06WithinBudget(waterM06Ranked(req), waterM06BudgetParam(req.body.budget), waterM06AttritionParam(req.body.attrition, waterM06MaxAttrition(req)), waterM06PassParam(req.body.pass), waterM06MaxAttrition(req))
  const d = waterM06Session(req)
  d.waterM06Progressed = d.waterM06Progressed || {}
  const now = new Date()
  plan.toProgress.forEach(function (r) {
    d.waterM06Progressed[r.id] = { ts: now.getTime(), display: waterM06Stamp(now), iso: now.toISOString(), by: waterM06Author(d, r.sbi), budget: plan.budget, attrition: plan.attrition }
  })
  d.waterM06ListFlash = { count: plan.toProgress.length, budget: wdGbp(plan.budget), attrition: plan.attrition, minScore: plan.minScore }
  // Save before redirecting (the kit writes session files after the redirect goes out).
  req.session.save(function () { res.redirect('/WaterManagementM06/caselist?tab=ranking') })
})

// Application page for a case on the list (one accordion section per application
// question). All the made-up answers and scores come from
// data/water-management-answers.js, which also drives the caselist Score column.
const waterM06AnswersPath = path.join(__dirname, 'data', 'water-management-m06-answers.js')
// Old standalone application URL: every application is a case now, so open its tab.
router.get('/WaterManagementM06/application', function (req, res) {
  res.redirect('/WaterManagementM06/case/application?id=' + encodeURIComponent(req.query.id || ''))
})

// ============================================================
// Water management CASES (every one of the 200 applications).
// A case has Tasks / Application / Timeline / Notes, in the Grasslands order.
//   Tasks: a task list with ONE task, "Check for duplication" (decision: No duplicate ->
//   status Complete, Duplicate -> red Duplicate tag), then an Outcome with three options -
//   Remove application, Withdraw application, Progress application. An outcome does not
//   need the task to be done first (it can be done offline). Picking one reveals its
//   mandatory note on this Tasks screen; Continue opens a confirmation page showing the
//   note, and Confirm records it. An outcome is final: the case reloads as "Case removed / withdrawn /
//   progressed" with a success banner (shown once).
// Kept in the session:
//   data.waterM06Dup[id]       = { decision: 'duplicate' | 'no-duplicate', ts, display, iso, by }
//   data.waterM06Removed[id]   = outcome record  -> status Rejected
//   data.waterM06Rejected[id]  = outcome record  -> status Rejected as duplicate
//   data.waterM06WithdrawnDup[id] -> Withdrawn as duplicate;  data.waterM06Returned[id] -> Returned to customer
//   data.waterM06Withdrawn[id] = outcome record  -> status Withdrawn
//   data.waterM06Progressed[id]= outcome record (or a bulk record from Progress list, no note)
//   data.waterM06Notes[id]     = [ { id, ts, display, iso, reason, note, by, kind } ]  newest first
// outcome record = { ts, display, iso, by, note, noteId }
// ============================================================
const WATERM06_USER = 'A Jones'
const WATERM06_OUTCOMES = {
  withdraw: {
    store: 'waterM06Withdrawn', kind: 'withdrawn', menu: 'Withdraw application', menuHint: 'The applicant has withdrawn it. Takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to withdraw this application?',
    bullets: ['mark it as withdrawn', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for withdrawing this application.',
    button: 'Confirm withdrawal', error: 'Enter a note explaining why this application is being withdrawn',
    reason: 'Application withdrawn', title: 'Case withdrawn', done: 'withdrawn',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Withdrawn'
  },
  withdrawdup: {
    store: 'waterM06WithdrawnDup', kind: 'withdrawn-duplicate', menu: 'Withdraw as duplicate', menuHint: 'The applicant has withdrawn it because it is a duplicate. Takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to withdraw this application as a duplicate?',
    bullets: ['mark it as withdrawn as a duplicate', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for withdrawing this application as a duplicate.',
    button: 'Confirm withdrawal', error: 'Enter a note explaining why this application is being withdrawn as a duplicate',
    reason: 'Application withdrawn as a duplicate', title: 'Case withdrawn as a duplicate', done: 'withdrawn as a duplicate',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Withdrawn'
  },
  reject: {
    store: 'waterM06Removed', kind: 'rejected', menu: 'Reject application', menuHint: 'Rejects it, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to reject this application?',
    bullets: ['reject the application', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for rejecting this application.',
    button: 'Confirm rejection', error: 'Enter a note explaining why you are rejecting this application',
    reason: 'Application rejected', title: 'Case rejected', done: 'rejected',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Rejected'
  },
  rejectdup: {
    store: 'waterM06Rejected', kind: 'rejected-duplicate', menu: 'Reject as duplicate', menuHint: 'Rejects it as a duplicate, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to reject this application as a duplicate?',
    bullets: ['reject it as a duplicate', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for rejecting this application as a duplicate.',
    button: 'Confirm rejection', error: 'Enter a note explaining why you are rejecting this application as a duplicate',
    reason: 'Application rejected as a duplicate', title: 'Case rejected as a duplicate', done: 'rejected as a duplicate',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Rejected'
  },
  return: {
    store: 'waterM06Returned', kind: 'returned', menu: 'Return to customer', menuHint: 'Sends it back to the customer, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to return this application to the customer?',
    bullets: ['return the application to the customer', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for returning this application to the customer.',
    button: 'Confirm return', error: 'Enter a note explaining why you are returning this application to the customer',
    reason: 'Application returned to customer', title: 'Case returned to customer', done: 'returned to the customer',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Returned'
  },
  // Not a decision a caseworker can make: only used to describe a case moved on by the bulk Progress list.
  progress: { store: 'waterM06Progressed', kind: 'progressed', title: 'Case progressed', done: 'progressed', after: 'It has moved to the next stage.', summary: 'Progressed' }
}
// The decisions offered on a case, in the order shown.
const WATERM06_MENU = ['withdraw', 'reject', 'return']
// Who a note or decision is recorded against: the person the SBI's issue is assigned to, otherwise the signed-in user.
function waterM06Author (d, sbi) {
  return (d.waterM06Who || {})[sbi] || WATERM06_USER
}
function waterM06Stamp (d) {
  const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  let h = d.getHours()
  const ap = h >= 12 ? 'pm' : 'am'
  h = h % 12 || 12
  return d.getDate() + ' ' + m[d.getMonth()] + ' ' + d.getFullYear() + ' at ' + h + ':' + String(d.getMinutes()).padStart(2, '0') + ap
}
function waterM06Session (req) {
  const d = req.session.data
  d.waterM06Rejected = d.waterM06Rejected || {}
  d.waterM06Capped = d.waterM06Capped || {}
  d.waterM06IssueState = d.waterM06IssueState || {}
  d.waterM06Removed = d.waterM06Removed || {}
  d.waterM06WithdrawnDup = d.waterM06WithdrawnDup || {}
  d.waterM06Returned = d.waterM06Returned || {}
  d.waterM06Withdrawn = d.waterM06Withdrawn || {}
  d.waterM06Progressed = d.waterM06Progressed || {}
  d.waterM06Notes = d.waterM06Notes || {}
  return d
}
// Context for a case page (any of the 200 applications), or null for an unknown ID.
function waterM06CaseCtx (req, id) {
  delete require.cache[require.resolve(waterM06CasesPath)]
  delete require.cache[require.resolve(waterM06AnswersPath)]
  const answers = require(waterM06AnswersPath)
  const cases = waterM06ScenarioCases(req)
  const c = cases.find(function (x) { return x.id === id })
  if (!c) return null
  const d = waterM06Session(req)
  const maps = waterM06Maps(req)
  const windowClosed = d.waterM06Window === 'closed'
  const others = cases.filter(function (x) { return x.sbi === c.sbi && (!x.closedOnly || windowClosed) }).map(function (x) {
    const st = waterM06StatusOf(x, maps)
    // likely: the same score and grant value as this case (from the data, so it does not
    // change when a case is removed and shows as 0%)
    return { id: x.id, isThis: x.id === id, status: st, tag: WATERM06_STATUS_TAG[st] }
  })
  const caseStatus = waterM06StatusOf(c, maps)
  // The one outcome record this case has, if any (a bulk Progress list record has no note).
  let outcome = null
  const typeOf = { 'Rejected as duplicate': 'rejectdup', 'Rejected': 'reject', 'Returned to customer': 'return', 'Withdrawn as duplicate': 'withdrawdup', 'Progressed': 'progress' }
  if (typeOf[caseStatus]) outcome = Object.assign({ type: typeOf[caseStatus] }, d[WATERM06_OUTCOMES[typeOf[caseStatus]].store][id])
  else if (caseStatus === 'Withdrawn' && d.waterM06Withdrawn[id]) outcome = Object.assign({ type: 'withdraw' }, d.waterM06Withdrawn[id])
  if (outcome && outcome.budget) outcome.budgetDisplay = wdGbp(outcome.budget)
  return {
    c: c, profile: answers.waterProfileFor(c), others: others, caseStatus: caseStatus,
    final: caseStatus !== 'Application received', outcome: outcome,
    seededWithdrawn: caseStatus === 'Withdrawn' && !d.waterM06Withdrawn[id],
    notes: d.waterM06Notes[id] || []
  }
}
function waterM06CaseOr (req, res, id) {
  res.set('Cache-Control', 'no-store')
  const ctx = waterM06CaseCtx(req, id)
  if (!ctx) res.redirect('/WaterManagementM06/caselist')
  return ctx
}
function waterM06GoTasks (res, id, extra) { res.redirect('/WaterManagementM06/case/tasks?id=' + id + (extra || '')) }

router.get('/WaterManagementM06/case/tasks', function (req, res) {
  const ctx = waterM06CaseOr(req, res, req.query.id)
  if (!ctx) return
  waterM06RenderTasks(req, res, ctx)
})
function waterM06RenderTasks (req, res, ctx, extra) {
  const d = waterM06Session(req)
  // The success banner belongs to the redirect straight after an outcome: show it once,
  // then clear the flag (and the page is no-store so Back never replays it).
  ctx.justDone = d.waterM06Flash === ctx.c.id
  delete d.waterM06Flash
  ctx.outcomeError = req.query.error === 'outcome'
  ctx.outcomes = WATERM06_OUTCOMES
  ctx.menu = WATERM06_MENU
  ctx.formType = ''      // the outcome picked when the form is shown again with an error
  ctx.formNotes = {}     // the notes typed so far, by outcome
  ctx.noteError = ''     // the outcome whose note is missing
  Object.assign(ctx, extra || {})
  res.render('WaterManagementM06/case/tasks', ctx)
}

// ----- the three outcomes -----
// 1. On Tasks the caseworker picks an outcome; each option reveals its note field (the
//    note is mandatory). 2. A confirmation page shows what will happen and the note.
//    3. Confirm records it. The chosen outcome + note wait in data.waterM06Pending[id].
router.post('/WaterManagementM06/case/outcome-choose', function (req, res) {
  const ctx = waterM06CaseOr(req, res, req.body.id)
  if (!ctx) return
  if (ctx.final) return waterM06GoTasks(res, ctx.c.id)
  const notes = {}
  WATERM06_MENU.forEach(function (k) { notes[k] = req.body['note-' + k] || '' })
  const type = req.body.type
  if (WATERM06_MENU.indexOf(type) === -1) return waterM06RenderTasks(req, res, ctx, { outcomeError: true, formNotes: notes })
  const text = String(notes[type]).trim()
  if (!text) return waterM06RenderTasks(req, res, ctx, { formType: type, formNotes: notes, noteError: type })
  const d = waterM06Session(req)
  d.waterM06Pending = d.waterM06Pending || {}
  d.waterM06Pending[ctx.c.id] = { type: type, note: text }
  req.session.save(function () { res.redirect('/WaterManagementM06/case/outcome?id=' + ctx.c.id) })
})
router.get('/WaterManagementM06/case/outcome', function (req, res) {
  const ctx = waterM06CaseOr(req, res, req.query.id)
  if (!ctx) return
  const pending = (waterM06Session(req).waterM06Pending || {})[ctx.c.id]
  if (ctx.final || !pending) return waterM06GoTasks(res, ctx.c.id)
  ctx.type = pending.type
  ctx.o = WATERM06_OUTCOMES[pending.type]
  ctx.note = pending.note
  res.render('WaterManagementM06/case/outcome', ctx)
})
router.post('/WaterManagementM06/case/outcome', function (req, res) {
  const ctx = waterM06CaseOr(req, res, req.body.id)
  if (!ctx) return
  const d = waterM06Session(req)
  const pending = (d.waterM06Pending || {})[ctx.c.id]
  if (ctx.final || !pending) return waterM06GoTasks(res, ctx.c.id)
  const o = WATERM06_OUTCOMES[pending.type]
  const now = new Date()
  const noteId = String(now.getTime())
  const rec = { ts: now.getTime(), display: waterM06Stamp(now), iso: now.toISOString(), by: waterM06Author(d, ctx.c.sbi), note: pending.note, noteId: noteId }
  d[o.store][ctx.c.id] = rec
  d.waterM06Notes[ctx.c.id] = [{ id: noteId, ts: rec.ts, display: rec.display, iso: rec.iso, reason: o.reason, note: pending.note, by: waterM06Author(d, ctx.c.sbi), kind: o.kind }].concat(d.waterM06Notes[ctx.c.id] || [])
  delete d.waterM06Pending[ctx.c.id]
  d.waterM06Flash = ctx.c.id
  // The kit keeps sessions in files and writes them AFTER the redirect headers have
  // gone out, so the next request could arrive before the outcome is stored. Save
  // first, then redirect.
  req.session.save(function () { waterM06GoTasks(res, ctx.c.id) })
})
router.get('/WaterManagementM06/case/remove', function (req, res) {
  waterM06GoTasks(res, encodeURIComponent(req.query.id || ''))
})


// ----- the other tabs -----
router.get('/WaterManagementM06/case/application', function (req, res) {
  const ctx = waterM06CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementM06/case/application', Object.assign(ctx, require(waterM06AnswersPath).waterApplication(ctx.c)))
})
router.get('/WaterManagementM06/case/timeline', function (req, res) {
  const ctx = waterM06CaseOr(req, res, req.query.id)
  if (!ctx) return
  const c = ctx.c
  // Application received: the case's date at a made-up working-hours time.
  const h = ((c.seed * 2654435761) >>> 0) >>> 9
  const recv = new Date(grassDateVal(c.date))
  recv.setHours(8 + h % 9, (h >>> 4) % 60)
  const titles = { capped: 'Capped value set', 'rejected-duplicate': 'Application rejected as a duplicate', rejected: 'Application rejected', 'withdrawn-duplicate': 'Application withdrawn as a duplicate', returned: 'Application returned to customer', withdrawn: 'Application withdrawn', progressed: 'Application progressed', note: 'Note added', contacted: 'Customer contacted' }
  const events = ctx.notes.map(function (n) {
    return { title: titles[n.kind] || 'Note added', by: n.by, ts: n.ts, display: n.display, iso: n.iso, noteId: n.id }
  })
  // Progressed in bulk by Progress list (no note).
  if (ctx.outcome && ctx.outcome.type === 'progress' && !ctx.outcome.noteId) {
    events.push({ title: 'Application progressed', by: ctx.outcome.by, ts: ctx.outcome.ts, display: ctx.outcome.display, iso: ctx.outcome.iso })
  }
  if (ctx.seededWithdrawn) {
    // Withdrawn by the applicant a few days after it was received (made up from the ID).
    const w = new Date(recv.getTime() + (3 + (h >>> 3) % 20) * 86400000)
    w.setHours(9 + (h >>> 7) % 8, (h >>> 11) % 60)
    events.push({ title: 'Application withdrawn', by: 'the applicant', ts: w.getTime(), display: waterM06Stamp(w), iso: w.toISOString() })
  }
  events.push({ title: 'Application received', by: 'the applicant', ts: recv.getTime(), display: waterM06Stamp(recv), iso: recv.toISOString() })
  events.sort(function (a, b) { return b.ts - a.ts })
  ctx.events = events
  res.render('WaterManagementM06/case/timeline', ctx)
})
router.get('/WaterManagementM06/case/notes', function (req, res) {
  const ctx = waterM06CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementM06/case/notes', ctx)
})
router.get('/WaterManagementM06/case/add-note', function (req, res) {
  const ctx = waterM06CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementM06/case/add-note', ctx)
})
router.post('/WaterManagementM06/case/add-note', function (req, res) {
  const ctx = waterM06CaseOr(req, res, req.body.id)
  if (!ctx) return
  const text = String(req.body.noteText || '').trim()
  if (!text) {
    ctx.error = 'Enter a note'
    return res.render('WaterManagementM06/case/add-note', ctx)
  }
  const d = waterM06Session(req)
  const now = new Date()
  d.waterM06Notes[ctx.c.id] = [{ id: String(now.getTime()), ts: now.getTime(), display: waterM06Stamp(now), iso: now.toISOString(), reason: 'Note added', note: text, by: waterM06Author(d, ctx.c.sbi), kind: 'note' }].concat(d.waterM06Notes[ctx.c.id] || [])
  req.session.save(function () { res.redirect('/WaterManagementM06/case/notes?id=' + ctx.c.id) })
})

// ----- Woodlands routes -----
router.get('/Woodlands/caselist', function (req, res) {
  res.render('Woodlands/caselist', { view: wdView(req) })
})

// Calculate entitlement — the input screen for a single application.
// When reached from the WMP caseworking task (?from=wmp) the journey opens in a new
// tab, so record where to return to; otherwise clear it so the normal Woodlands
// journey never shows a WMP return link.
router.get('/Woodlands/calculate', function (req, res) {
  const c = wdFindCase(req.query.id)
  if (!c) return res.redirect('/Woodlands/caselist')
  if (req.query.from === 'wmp') req.session.data.wmpEntReturn = '/WMP/caseWmp/record-eligible-area'
  else delete req.session.data.wmpEntReturn
  // The kit snapshots session data into the template `data` before this handler
  // runs, so mirror the change onto res.locals.data for THIS render too (otherwise
  // the back link only updates from the next page onwards).
  if (res.locals.data) res.locals.data.wmpEntReturn = req.session.data.wmpEntReturn
  res.render('Woodlands/calculate', { c: c, values: {}, error: null })
})

// Validate the entered FC available area; on success render the Confirm screen.
router.post('/Woodlands/calculate', function (req, res) {
  const c = wdFindCase(req.body.id)
  if (!c) return res.redirect('/Woodlands/caselist')
  const raw = (req.body.fcArea === undefined ? '' : req.body.fcArea).toString().trim()
  const num = Number(raw)
  let error = null
  if (raw === '') error = 'Enter the total area of eligible woodland'
  else if (isNaN(num) || num <= 0) error = 'Total area of eligible woodland must be a number greater than 0'
  else if (num > c.appliedAreaHa) error = 'Total area of eligible woodland cannot be more than the applied for area (' + c.appliedAreaHa + ' hectares)'
  if (error) {
    return res.render('Woodlands/calculate', { c: c, values: { fcArea: raw }, error: error })
  }
  const claim = wdClaimAmount(num)
  res.render('Woodlands/confirm', {
    c: c, fcArea: num, claim: claim, claimDisplay: wdGbp2(claim)
  })
})

// Already-created entitlement view — reached from a caselist ID that already has
// an entitlement. Uses the same "Claim amount confirmed" screen as the confirm step.
router.get('/Woodlands/entitlement', function (req, res) {
  const c = wdFindCase(req.query.id)
  if (!c) return res.redirect('/Woodlands/caselist')
  const area = wdEntArea(c, req)
  if (area === null) return res.redirect('/Woodlands/calculate?id=' + encodeURIComponent(c.id))
  const claim = wdClaimAmount(area)
  res.render('Woodlands/confirmed', {
    c: c, claim: claim, claimDisplay: wdGbp2(claim), entDate: wdEntDate(c, req)
  })
})

// Confirm — persist the entitlement (session) and return to the caselist.
router.post('/Woodlands/confirm', function (req, res) {
  const c = wdFindCase(req.body.id)
  if (!c) return res.redirect('/Woodlands/caselist')
  const num = Number(req.body.fcArea)
  if (isNaN(num) || num <= 0 || num > c.appliedAreaHa) {
    return res.redirect('/Woodlands/calculate?id=' + encodeURIComponent(c.id))
  }
  if (!req.session.data.woodlandsEntitlements) req.session.data.woodlandsEntitlements = {}
  if (!req.session.data.woodlandsEntitlementDates) req.session.data.woodlandsEntitlementDates = {}
  req.session.data.woodlandsEntitlements[c.id] = num
  req.session.data.woodlandsEntitlementDates[c.id] = wdToday()
  const claim = wdClaimAmount(num)
  res.render('Woodlands/confirmed', {
    c: c, claim: claim, claimDisplay: wdGbp2(claim), entDate: wdToday()
  })
})

// ----- Case admin console (new entitlements design) -----
// A single, stateful page (the "Claims" tab) that replaces the multi-screen
// calculate -> confirm -> confirmed flow. It is case-driven (?id=<caseId>) and
// reads the case identity (id / business / SBI / status) from the Woodlands data
// so the console header stays in sync with the caselist row it was opened from.
//
// Woodlands has exactly ONE entitlement available per applicant ("Woodland
// creation"), so the entitlement lifecycle has three positions, shown across the
// two demo cases wired from the caselist:
//   - Empty (2nd caselist case): no entitlement, no claim. You can create the one
//     entitlement; once created it moves to "Awaiting a claim" and you cannot
//     create another (1 of 1).
//   - Claimed (3rd caselist case): the entitlement has been created AND a claim
//     submitted against it. The entitlement is now locked — it cannot be created,
//     changed or deleted.
const WD_CONSOLE = {
  scheme: 'Woodland Creation',
  unitPrice: 1200,      // £ per hectare
  maxCreatable: 1       // Woodlands: only one "Woodland creation" entitlement per applicant
}
// The 3rd caselist case loads pre-populated with a created entitlement + a claim.
const WD_CONSOLE_CLAIMED_ID = 'WMP-2F7-LPR'
const WD_CONSOLE_CLAIM = {
  entitledHa: 4.5, entitledValue: 5400,
  claimedHa: 4.2, claimedValue: 5040,
  paymentDate: '7 August 2026',
  status: 'Payment scheduled', statusTag: 'blue'
}
// The single entitlement created through the console this session, per case id.
// {} -> { 'WMP-1T9-RXN': { ha, value } }. At most one entry per case (max 1).
function wdConsoleCreatedFor (req, id) {
  const map = (req.session.data && req.session.data.wdConsoleCreated) || {}
  return map[id] || null
}
// Render the console for one case with its current state. `opts` carries transient
// form state (open form, entered value, validation error).
function wdRenderConsole (req, res, id, opts) {
  opts = opts || {}
  const c = wdFindCase(id)
  if (!c) return res.redirect('/Woodlands/caselist')
  const claimed = (id === WD_CONSOLE_CLAIMED_ID)
  // Session-created entitlement (empty case only — the claimed case is locked).
  const created = claimed ? null : wdConsoleCreatedFor(req, id)
  const createdCount = claimed ? 1 : (created ? 1 : 0)
  const canCreate = createdCount < WD_CONSOLE.maxCreatable && !claimed
  res.render('Woodlands/case-admin', {
    con: WD_CONSOLE,
    c: c,
    unitPriceDisplay: wdGbp(WD_CONSOLE.unitPrice),
    createdCount: createdCount,
    canCreate: canCreate,
    awaiting: (created ? [{ ref: id + '/C1', haDisplay: created.ha, valueDisplay: wdGbp(created.value) }] : []),
    claim: claimed ? {
      ref: id + '/C1',
      entitledDisplay: WD_CONSOLE_CLAIM.entitledHa + ' ha',
      claimedDisplay: WD_CONSOLE_CLAIM.claimedHa + ' ha · ' + wdGbp(WD_CONSOLE_CLAIM.claimedValue),
      paymentDate: WD_CONSOLE_CLAIM.paymentDate,
      status: WD_CONSOLE_CLAIM.status,
      statusTag: WD_CONSOLE_CLAIM.statusTag,
      differs: WD_CONSOLE_CLAIM.claimedValue !== WD_CONSOLE_CLAIM.entitledValue
    } : null,
    // Only open the create form where creating is actually allowed.
    openForm: opts.openForm === true && canCreate,
    // Show the "Entitlement created" confirmation after a successful create.
    justCreated: opts.justCreated === true && created !== null,
    value: opts.value || '',
    error: opts.error || null
  })
}

router.get('/Woodlands/case-admin', function (req, res) {
  wdRenderConsole(req, res, req.query.id, {
    openForm: req.query.create === '1',
    justCreated: req.query.created === '1'
  })
})

// Save the applicant's single entitlement into "Awaiting a claim" (session).
router.post('/Woodlands/case-admin', function (req, res) {
  const id = req.body.id
  const c = wdFindCase(id)
  if (!c) return res.redirect('/Woodlands/caselist')
  const backToCase = '/Woodlands/case-admin?id=' + encodeURIComponent(id)
  // A claim has been made — the entitlement is locked; nothing to create.
  if (id === WD_CONSOLE_CLAIMED_ID) return res.redirect(backToCase)
  const raw = (req.body.ha === undefined ? '' : req.body.ha).toString().trim()
  const num = Number(raw)
  let error = null
  if (wdConsoleCreatedFor(req, id)) error = 'An entitlement has already been created for this applicant'
  else if (raw === '') error = 'Enter the number of hectares'
  else if (isNaN(num) || num <= 0) error = 'Number of hectares must be a number greater than 0'
  if (error) {
    return wdRenderConsole(req, res, id, { openForm: true, value: raw, error: error })
  }
  if (!req.session.data.wdConsoleCreated) req.session.data.wdConsoleCreated = {}
  req.session.data.wdConsoleCreated[id] = { ha: num, value: Math.round(num * WD_CONSOLE.unitPrice) }
  res.redirect(backToCase + '&created=1')
})

// ============================================================
// WoodlandsMVP — v2 of the Woodlands entitlement journey with the reviewed
// content applied ("entitlement" replaced by "claim type" / "settlement value",
// service name "Grant management"). Same cases and the same threshold pricing as
// V1 (data/woodlands-cases.js via the wd* helpers above), but its own caselist,
// journey templates and console state so the two versions can be demoed side by
// side without one overwriting the other.
//   caselist -> Calculate settlement value -> Confirm -> Claim settlement
// The top two caselist rows open the v2 case console instead:
//   WMP-1G6-JRT (Hazelcombe Estate)  — claim type created and a claim settled
//   WMP-1T9-RXN (Elmwood Land Co)    — nothing created yet
// ============================================================
const WMVP_CONSOLE_CLAIMED_ID = 'WMP-1G6-JRT'
const WMVP_CONSOLE_EMPTY_ID = 'WMP-1T9-RXN'
const WMVP_CLAIM = {
  entitledHa: 4.5,
  claimedHa: 4.2, claimedValue: 5040,
  paymentDate: '7 August 2026',
  status: 'Payment scheduled', statusTag: 'blue'
}

// Application-ID search term, held under its own session key so the v2 caselist
// search is independent of the V1 one.
function wmvpSearchTerm (req) {
  if (req.query.searchWood !== undefined) return req.query.searchWood
  return (req.session.data && req.session.data.searchWoodMvp) || ''
}
function wmvpView (req) {
  if (req.query.searchWood !== undefined && req.session.data) req.session.data.searchWoodMvp = req.query.searchWood
  let rows = wdRows(req)
  const term = (wmvpSearchTerm(req) || '').toString().trim().toLowerCase()
  if (term) rows = rows.filter(function (r) { return r.id.toLowerCase().indexOf(term) !== -1 })
  const st = wdSortState(req)
  rows = wdSortRows(rows, st)
  const view = grassPaginate(rows, parseInt(req.query.page, 10))
  view.sort = st.sort
  view.dir = st.dir
  view.search = wmvpSearchTerm(req)
  return view
}

// ----- WoodlandsMVP routes -----
router.get('/WoodlandsMVP/caselist', function (req, res) {
  res.render('WoodlandsMVP/caselist', {
    view: wmvpView(req),
    consoleClaimedId: WMVP_CONSOLE_CLAIMED_ID,
    consoleEmptyId: WMVP_CONSOLE_EMPTY_ID
  })
})

// Enter the FC-approved area for a single application.
router.get('/WoodlandsMVP/calculate', function (req, res) {
  const c = wdFindCase(req.query.id)
  if (!c) return res.redirect('/WoodlandsMVP/caselist')
  if (req.query.from === 'wmp') req.session.data.wmpEntReturn = '/WMP/caseWmp/record-eligible-area'
  else delete req.session.data.wmpEntReturn
  // The kit snapshots session data into the template `data` before this handler
  // runs, so mirror the change onto res.locals.data for THIS render too.
  if (res.locals.data) res.locals.data.wmpEntReturn = req.session.data.wmpEntReturn
  res.render('WoodlandsMVP/calculate', { c: c, values: {}, error: null })
})

// Validate the entered approved area; on success render the Confirm screen.
router.post('/WoodlandsMVP/calculate', function (req, res) {
  const c = wdFindCase(req.body.id)
  if (!c) return res.redirect('/WoodlandsMVP/caselist')
  const raw = (req.body.fcArea === undefined ? '' : req.body.fcArea).toString().trim()
  const num = Number(raw)
  let error = null
  if (raw === '') error = 'Enter the total area of approved woodland'
  else if (isNaN(num) || num <= 0) error = 'Total area of approved woodland must be a number greater than 0'
  else if (num > c.appliedAreaHa) error = 'Total area of approved woodland cannot be more than the applied for area (' + c.appliedAreaHa + ' hectares)'
  if (error) {
    return res.render('WoodlandsMVP/calculate', { c: c, values: { fcArea: raw }, error: error })
  }
  const claim = wdClaimAmount(num)
  res.render('WoodlandsMVP/confirm', {
    c: c, fcArea: num, claim: claim, claimDisplay: wdGbp2(claim)
  })
})

// Already-set settlement value — reached from a caselist ID that already has one.
router.get('/WoodlandsMVP/settlement', function (req, res) {
  const c = wdFindCase(req.query.id)
  if (!c) return res.redirect('/WoodlandsMVP/caselist')
  const area = wdEntArea(c, req)
  if (area === null) return res.redirect('/WoodlandsMVP/calculate?id=' + encodeURIComponent(c.id))
  const claim = wdClaimAmount(area)
  res.render('WoodlandsMVP/confirmed', {
    c: c, claim: claim, claimDisplay: wdGbp2(claim), entDate: wdEntDate(c, req)
  })
})

// Confirm — persist the settlement value (session, shared with V1 so a case that
// has been settled in either version reads back the same) and show the result.
router.post('/WoodlandsMVP/confirm', function (req, res) {
  const c = wdFindCase(req.body.id)
  if (!c) return res.redirect('/WoodlandsMVP/caselist')
  const num = Number(req.body.fcArea)
  if (isNaN(num) || num <= 0 || num > c.appliedAreaHa) {
    return res.redirect('/WoodlandsMVP/calculate?id=' + encodeURIComponent(c.id))
  }
  if (!req.session.data.woodlandsEntitlements) req.session.data.woodlandsEntitlements = {}
  if (!req.session.data.woodlandsEntitlementDates) req.session.data.woodlandsEntitlementDates = {}
  req.session.data.woodlandsEntitlements[c.id] = num
  req.session.data.woodlandsEntitlementDates[c.id] = wdToday()
  const claim = wdClaimAmount(num)
  res.render('WoodlandsMVP/confirmed', {
    c: c, claim: claim, claimDisplay: wdGbp2(claim), entDate: wdToday()
  })
})

// ----- v2 case admin console -----
// Same three lifecycle positions as V1, wired to the top two caselist rows: the
// claimed case is locked; the empty case can create its one claim type.
// Claimed state: the seeded case starts claimed; the footer shortcuts override it
// per session (wmvpConsoleClaimed[id] = true / false).
function wmvpIsClaimed (req, id) {
  const map = (req.session.data && req.session.data.wmvpConsoleClaimed) || {}
  if (map[id] !== undefined) return map[id] === true
  return id === WMVP_CONSOLE_CLAIMED_ID
}
function wmvpCreatedFor (req, id) {
  const map = (req.session.data && req.session.data.wmvpConsoleCreated) || {}
  return map[id] || null
}
function wmvpRenderConsole (req, res, id, opts) {
  opts = opts || {}
  const c = wdFindCase(id)
  if (!c) return res.redirect('/WoodlandsMVP/caselist')
  const claimed = wmvpIsClaimed(req, id)
  const created = claimed ? null : wmvpCreatedFor(req, id)
  const createdCount = claimed ? 1 : (created ? 1 : 0)
  const canCreate = createdCount < WD_CONSOLE.maxCreatable && !claimed
  const mode = opts.mode === 'change' ? 'change' : 'create'
  // Drop a success banner that no longer matches the state (e.g. a bookmarked
  // ?created=1 after the item has been deleted).
  let banner = opts.banner || null
  if (banner === 'Claimable item deleted') { if (created !== null || claimed) banner = null }
  else if (banner && created === null) banner = null
  res.render('WoodlandsMVP/case-admin', {
    con: WD_CONSOLE,
    c: c,
    createdCount: createdCount,
    canCreate: canCreate,
    awaiting: (created ? [{ ref: id + '/C1', haDisplay: created.ha }] : []),
    claim: claimed ? {
      ref: id + '/C1',
      entitledDisplay: WMVP_CLAIM.entitledHa + ' ha',
      claimedDisplay: WMVP_CLAIM.claimedHa + ' ha · ' + wdGbp(WMVP_CLAIM.claimedValue),
      paymentDate: WMVP_CLAIM.paymentDate,
      status: WMVP_CLAIM.status,
      statusTag: WMVP_CLAIM.statusTag
    } : null,
    // One form does both jobs: "create" while nothing exists, "change" to
    // overwrite the area on the item already awaiting a claim.
    openForm: opts.openForm === true && (mode === 'change' ? created !== null : canCreate),
    formMode: mode,
    banner: banner,
    // Changing pre-fills the current area; a validation re-render keeps whatever
    // was typed (including an empty box).
    value: opts.value !== undefined ? opts.value : (mode === 'change' && created ? created.ha : ''),
    error: opts.error || null
  })
}

// Direct entry to the Elmwood Land Co console from the index page, on a clean
// slate: drop anything created against the case in a previous run, clear the
// "opened from the WMP task" return link so the back link points at the v2
// caselist, and clear the caselist search so that list comes back unfiltered.
const WMVP_DIRECT_ID = 'WMP-1T9-RXN'
router.get('/WoodlandsMVP/start-case', function (req, res) {
  const d = req.session.data || (req.session.data = {})
  if (d.wmvpConsoleCreated) delete d.wmvpConsoleCreated[WMVP_DIRECT_ID]
  delete d.wmpEntReturn
  delete d.searchWoodMvp
  res.redirect('/WoodlandsMVP/case-admin?id=' + encodeURIComponent(WMVP_DIRECT_ID))
})

router.get('/WoodlandsMVP/case-admin', function (req, res) {
  // Opened in a new tab from the PA3 v8 "Record area" task: point the back link
  // at that task.
  if (req.query.from === 'v8' && req.query.id) {
    req.session.data.wmpEntReturn = '/pa3/v8/casework/caseworker/application/' + encodeURIComponent(req.query.id) + '/record-area'
    return req.session.save(function () {
      res.redirect('/WoodlandsMVP/case-admin?id=' + encodeURIComponent(req.query.id))
    })
  }
  wmvpRenderConsole(req, res, req.query.id, {
    openForm: req.query.create === '1' || req.query.change === '1',
    mode: req.query.change === '1' ? 'change' : 'create',
    banner: (req.query.created === '1' ? 'Claimable item created'
      : (req.query.changed === '1' ? 'Claimable item changed'
        : (req.query.deleted === '1' ? 'Claimable item deleted' : null)))
  })
})

// Save the applicant's single claim type into "Awaiting a claim" (session).
// mode=change overwrites the area on the item that is already there.
router.post('/WoodlandsMVP/case-admin', function (req, res) {
  const id = req.body.id
  const c = wdFindCase(id)
  if (!c) return res.redirect('/WoodlandsMVP/caselist')
  const backToCase = '/WoodlandsMVP/case-admin?id=' + encodeURIComponent(id)
  // A claim has been made — the claim type is locked; nothing to create.
  if (wmvpIsClaimed(req, id)) return res.redirect(backToCase)
  const mode = req.body.mode === 'change' ? 'change' : 'create'
  const existing = wmvpCreatedFor(req, id)
  // Nothing to change (already deleted, or a stale form) — start again.
  if (mode === 'change' && !existing) return res.redirect(backToCase)
  const raw = (req.body.ha === undefined ? '' : req.body.ha).toString().trim()
  const num = Number(raw)
  let error = null
  if (mode === 'create' && existing) error = 'A claim type has already been created for this applicant'
  else if (raw === '') error = 'Enter the number of hectares'
  else if (isNaN(num) || num <= 0) error = 'Number of hectares must be a number greater than 0'
  if (error) {
    return wmvpRenderConsole(req, res, id, { openForm: true, mode: mode, value: raw, error: error })
  }
  if (!req.session.data.wmvpConsoleCreated) req.session.data.wmvpConsoleCreated = {}
  req.session.data.wmvpConsoleCreated[id] = { ha: num, value: wdClaimAmount(num) }
  res.redirect(backToCase + (mode === 'change' ? '&changed=1' : '&created=1'))
})

// Prototype shortcut (footer link): jump the case straight to "Awaiting a claim"
// with a 12 ha Woodland management plan.
router.get('/WoodlandsMVP/case-admin/set-awaiting', function (req, res) {
  const id = req.query.id
  const c = wdFindCase(id)
  if (!c) return res.redirect('/WoodlandsMVP/caselist')
  if (!req.session.data.wmvpConsoleClaimed) req.session.data.wmvpConsoleClaimed = {}
  req.session.data.wmvpConsoleClaimed[id] = false
  if (!req.session.data.wmvpConsoleCreated) req.session.data.wmvpConsoleCreated = {}
  req.session.data.wmvpConsoleCreated[id] = { ha: 12, value: wdClaimAmount(12) }
  res.redirect('/WoodlandsMVP/case-admin?id=' + encodeURIComponent(id))
})

// Prototype shortcut (footer link): set the case to "Submitted claim".
router.get('/WoodlandsMVP/case-admin/set-claimed', function (req, res) {
  const id = req.query.id
  if (!wdFindCase(id)) return res.redirect('/WoodlandsMVP/caselist')
  if (!req.session.data.wmvpConsoleClaimed) req.session.data.wmvpConsoleClaimed = {}
  req.session.data.wmvpConsoleClaimed[id] = true
  if (req.session.data.wmvpConsoleCreated) delete req.session.data.wmvpConsoleCreated[id]
  res.redirect('/WoodlandsMVP/case-admin?id=' + encodeURIComponent(id))
})

// Delete the claim type awaiting a claim — confirmation screen, then removal.
// Only reachable while the item exists and nothing has been claimed against it.
router.get('/WoodlandsMVP/case-admin/delete', function (req, res) {
  const id = req.query.id
  const c = wdFindCase(id)
  if (!c) return res.redirect('/WoodlandsMVP/caselist')
  const backToCase = '/WoodlandsMVP/case-admin?id=' + encodeURIComponent(id)
  const created = wmvpIsClaimed(req, id) ? null : wmvpCreatedFor(req, id)
  if (!created) return res.redirect(backToCase)
  res.render('WoodlandsMVP/case-admin-delete', {
    con: WD_CONSOLE,
    c: c,
    item: { ref: id + '/C1', haDisplay: created.ha }
  })
})

router.post('/WoodlandsMVP/case-admin/delete', function (req, res) {
  const id = req.body.id
  const c = wdFindCase(id)
  if (!c) return res.redirect('/WoodlandsMVP/caselist')
  const backToCase = '/WoodlandsMVP/case-admin?id=' + encodeURIComponent(id)
  if (wmvpIsClaimed(req, id)) return res.redirect(backToCase)
  const map = (req.session.data && req.session.data.wmvpConsoleCreated) || null
  if (!map || !map[id]) return res.redirect(backToCase)
  delete map[id]
  res.redirect(backToCase + '&deleted=1')
})
// Assign screen — shows the ticked case(s) and a caseworker picker. The picker
// is every caseworker across all teams (autocomplete-enhanced in the template).
router.get('/Grasslands/caselist-assign', function (req, res) {
  const ctx = grassCtx(req)
  const ids = grassSelectedIds(req)
  const picked = grassApplyAssign(loadGrassCases(), req).filter(function (c) { return ids.indexOf(c.id) !== -1 })
  // Reassign if ANY picked case already has a caseworker; otherwise Assign.
  const anyAssigned = picked.some(function (c) { return c.assignee && c.assignee !== 'Not assigned' })
  // Give each row the id list MINUS itself, so the "Remove" link can reload the
  // page with that case dropped from the selection.
  const selected = picked.map(function (c) {
    return Object.assign({}, c, {
      removeIds: picked.filter(function (o) { return o.id !== c.id }).map(function (o) { return o.id })
    })
  })
  let caseworkers = []
  require(grasslandsTeamsPath).teams.forEach(function (t) { caseworkers = caseworkers.concat(t.caseworkers) })
  res.render('Grasslands/caselist-assign', { ctx: ctx, selected: selected, caseworkers: caseworkers, anyAssigned: anyAssigned })
})

// Confirm — record the chosen caseworker against every selected case, then
// return to the context tab where the Assignee column reflects the change.
router.get('/Grasslands/assign-confirm', function (req, res) {
  const ids = grassSelectedIds(req)
  const assignee = req.query.grassAssignee
  if (assignee && ids.length) {
    const map = req.session.data.grassAssign || {}
    ids.forEach(function (id) { map[id] = assignee })
    req.session.data.grassAssign = map
  }
  res.redirect('/Grasslands/caselist-team')
})

// Back-compat: the old All-cases tab is now the context tab with ctx = all.
router.get('/Grasslands/caselist-all', function (req, res) {
  res.redirect('/Grasslands/caselist-team?ctx=all')
})

// ============================================================
// WMP grant — Woodland Management Plan (PA3): a standalone functional area for
// the Forestry Commission review + claim-creation journey. A single "All cases"
// tab caselist (search by Case ID or SBI, Status filter, sortable, Assign) over
// data/wmp-cases.js, plus the case-detail journey in views/WMP/caseWmp/.
// Columns: Type · Case ID · Business · SBI · Submitted · Status · Assignee.
// Reuses the generic Grasslands helpers (grassPaginate / grassArr /
// grassTeamByCaseworker) where they aren't tied to the Grasslands data shape.
// ============================================================
const wmpCasesPath = path.join(__dirname, 'data', 'wmp-cases.js')
function loadWmpCases () {
  delete require.cache[require.resolve(wmpCasesPath)]
  return require(wmpCasesPath).cases
}

// Status value <-> display-name maps (values match the caselist macro checkboxes).
const WMP_STATUS_BY_VAL = {
  'application-received': 'Application received', 'awaiting-fc-review': 'Awaiting FC review',
  'fc-approved': 'FC approved', 'rejected-by-fc': 'Rejected by FC',
  'agreement-accepted': 'Agreement accepted', 'awaiting-claim': 'Awaiting claim'
}
const WMP_VAL_BY_STATUS = {}
Object.keys(WMP_STATUS_BY_VAL).forEach(function (v) { WMP_VAL_BY_STATUS[WMP_STATUS_BY_VAL[v]] = v })

// Effective status for a row — the live journey case (Mellor & Sons) renders its
// status from the session, defaulting to "Awaiting FC review".
function wmpEffStatus (c, req) {
  if (c.status === 'live') {
    const d = req.session.data || {}
    return d.caseStageWmp ? d.caseStatusWmp : 'Awaiting FC review'
  }
  return c.status
}

// ----- Sorting (server-side, whole filtered set before pagination). Default:
// submitted ascending (oldest first). Dates are GOV.UK style "D Month YYYY". -----
const WMP_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
function wmpDateVal (s) {
  const parts = String(s || '').trim().split(/\s+/)
  if (parts.length !== 3) return 0
  const d = parseInt(parts[0], 10)
  const m = WMP_MONTHS.indexOf(parts[1])
  const y = parseInt(parts[2], 10)
  if (isNaN(d) || m === -1 || isNaN(y)) return 0
  return new Date(y, m, d).getTime()
}
const WMP_SORT_KEYS = ['type', 'id', 'business', 'sbi', 'submitted', 'status', 'assignee']
function wmpSortState (req) {
  let sort = req.query.sort
  if (WMP_SORT_KEYS.indexOf(sort) === -1) sort = 'submitted'
  const dir = req.query.dir === 'desc' ? 'desc' : 'asc'
  return { sort: sort, dir: dir }
}
function wmpSortRows (rows, state, req) {
  const factor = state.dir === 'desc' ? -1 : 1
  const key = state.sort
  return rows.slice().sort(function (a, b) {
    if (key === 'submitted') return (wmpDateVal(a.submitted) - wmpDateVal(b.submitted)) * factor
    let av = key === 'status' ? wmpEffStatus(a, req) : a[key]
    let bv = key === 'status' ? wmpEffStatus(b, req) : b[key]
    av = String(av || '').toLowerCase()
    bv = String(bv || '').toLowerCase()
    if (av < bv) return -1 * factor
    if (av > bv) return 1 * factor
    return 0
  })
}
function wmpBuildView (rows, req) {
  const sortState = wmpSortState(req)
  const view = grassPaginate(wmpSortRows(rows, sortState, req), parseInt(req.query.page, 10))
  view.sort = sortState.sort
  view.dir = sortState.dir
  return view
}

// Reassignment overrides — picking a caseworker on the assign screen stores
// id -> assignee in the session; applied on load so it carries through without
// mutating the data file. Assigning also moves the case into that person's team.
function wmpApplyAssign (cases, req) {
  const map = (req.session.data && req.session.data.wmpAssign) || {}
  const teamOf = grassTeamByCaseworker()
  return cases.map(function (c) {
    if (!map[c.id]) return c
    return Object.assign({}, c, { assignee: map[c.id], team: teamOf[map[c.id]] || c.team })
  })
}
// The caselist Select checkboxes submit selectCaseWmp; normalise to an array.
function wmpSelectedIds (req) {
  const v = req.query.selectCaseWmp
  if (v === undefined || v === null || v === '') return []
  return Array.isArray(v) ? v : [v]
}

// Search (Case ID or SBI) + Status filter. Values persist in the session (the kit
// auto-stores GET params) so they survive sort / pagination links.
function wmpFilter (rows, req) {
  const d = req.session.data || {}
  const sNames = grassArr(d.filterStatusWmp).map(function (v) { return WMP_STATUS_BY_VAL[v] }).filter(Boolean)
  const search = (d.searchWmp || '').toString().trim().toLowerCase()
  return rows.filter(function (c) {
    if (sNames.length && sNames.indexOf(wmpEffStatus(c, req)) === -1) return false
    if (search) {
      const hitId = String(c.id).toLowerCase().indexOf(search) !== -1
      const hitSbi = String(c.sbi).toLowerCase().indexOf(search) !== -1
      if (!hitId && !hitSbi) return false
    }
    return true
  })
}
function wmpFilterState (req) {
  const d = req.session.data || {}
  return { status: grassArr(d.filterStatusWmp), search: (d.searchWmp || '').toString() }
}

// Caselist — the single "All cases" tab.
router.get('/WMP/caselist', function (req, res) {
  const base = wmpApplyAssign(loadWmpCases(), req)
  const rows = wmpFilter(base, req)
  res.render('WMP/caselist', { wmpFilters: wmpFilterState(req), view: wmpBuildView(rows, req) })
})

// Assign screen — shows the ticked case(s) and a caseworker picker.
router.get('/WMP/caselist-assign', function (req, res) {
  const ids = wmpSelectedIds(req)
  const picked = wmpApplyAssign(loadWmpCases(), req).filter(function (c) { return ids.indexOf(c.id) !== -1 })
  const anyAssigned = picked.some(function (c) { return c.assignee && c.assignee !== 'Not assigned' })
  const selected = picked.map(function (c) {
    return Object.assign({}, c, {
      removeIds: picked.filter(function (o) { return o.id !== c.id }).map(function (o) { return o.id })
    })
  })
  let caseworkers = []
  require(grasslandsTeamsPath).teams.forEach(function (t) { caseworkers = caseworkers.concat(t.caseworkers) })
  res.render('WMP/caselist-assign', { selected: selected, caseworkers: caseworkers, anyAssigned: anyAssigned })
})

// Confirm — record the chosen caseworker against every selected case, then return
// to the caselist where the Assignee column reflects the change.
router.get('/WMP/assign-confirm', function (req, res) {
  const ids = wmpSelectedIds(req)
  const assignee = req.query.wmpAssignee
  if (assignee && ids.length) {
    const map = req.session.data.wmpAssign || {}
    ids.forEach(function (id) { map[id] = assignee })
    req.session.data.wmpAssign = map
  }
  res.redirect('/WMP/caselist')
})

// ----- WMP case-detail journey (views/WMP/caseWmp/) -----
// The live journey case is Mellor & Sons (WMP-6A8-DXE). Progress is held in the
// session as caseStageWmp, and the caselist status tag is mirrored into
// caseStatusWmp / caseStatusTagWmp so it updates as the caseworker advances.
// Stages: (unset)=awaiting-fc -> fc-accepted -> area-recorded|area-not-recorded
//         -> notified|not-notified -> agreement (Awaiting claim). fc-rejected ends it.
// The view pages are auto-rendered by the kit; only the POST actions live here.
function wmpSetStatus (req, text, tagClass) {
  req.session.data.caseStatusWmp = text
  req.session.data.caseStatusTagWmp = tagClass
}
const WMP_CASE_KEYS = [
  'caseStageWmp', 'caseStatusWmp', 'caseStatusTagWmp', 'agreementStageWmp',
  'decisionFcWmp', 'fcRejectReasonWmp', 'decisionAreaWmp', 'eligibleAreaRefWmp',
  'areaNotRecordedReasonWmp', 'decisionNotifyWmp', 'notifyCrmRefWmp', 'notNotifiedReasonWmp'
]

// FC review outcome — Accepted advances to the task list; Rejected ends the case.
router.post('/WMP/fc-outcome', function (req, res) {
  const d = req.session.data
  if (d.decisionFcWmp === 'Rejected') {
    d.caseStageWmp = 'fc-rejected'
    wmpSetStatus(req, 'Rejected by FC', 'govuk-tag govuk-tag--red')
  } else {
    d.caseStageWmp = 'fc-accepted'
    wmpSetStatus(req, 'FC approved', 'govuk-tag govuk-tag--green')
  }
  res.redirect('/WMP/caseWmp/tasks')
})

// Record eligible area — "recorded" completes task 1 (unlocks Notify customer);
// "not-recorded" flags it and leaves Notify customer unable to start.
router.post('/WMP/record-eligible-area', function (req, res) {
  const d = req.session.data
  d.caseStageWmp = (d.decisionAreaWmp === 'not-recorded') ? 'area-not-recorded' : 'area-recorded'
  wmpSetStatus(req, 'FC approved', 'govuk-tag govuk-tag--green')
  res.redirect('/WMP/caseWmp/tasks')
})

// Notify customer — "sent" completes task 2; "not-sent" flags it.
router.post('/WMP/notify-customer', function (req, res) {
  const d = req.session.data
  d.caseStageWmp = (d.decisionNotifyWmp === 'not-sent') ? 'not-notified' : 'notified'
  wmpSetStatus(req, 'FC approved', 'govuk-tag govuk-tag--green')
  res.redirect('/WMP/caseWmp/tasks')
})

// Complete FC review — moves the case to the agreement stage (Awaiting claim),
// which reveals the Agreement + Claims tabs.
router.post('/WMP/complete-fc-review', function (req, res) {
  const d = req.session.data
  d.caseStageWmp = 'agreement'
  d.agreementStageWmp = true
  wmpSetStatus(req, 'Awaiting claim', 'govuk-tag govuk-tag--purple')
  res.redirect('/WMP/caseWmp/agreement')
})

// Reset the WMP journey case back to "Awaiting FC review" (prototype convenience).
router.get('/WMP/reset-case', function (req, res) {
  WMP_CASE_KEYS.forEach(function (k) { delete req.session.data[k] })
  res.redirect('/WMP/caselist')
})

makeStageRoute('/tasklistStageGrass', {
  stageCountKey:    'stageCountGrass',
  stageKey:         'caseStageGrass',
  statusKey:        'caseStatusGrass',
  tagKey:           'caseStatusTagGrass',
  firstRedirect:    '/Grasslands/caselist',
  tasklistRedirect: '/Grasslands/caseGrass/tasklist-stage',
});

// ============================================================
// Grasslands/caseGrass routes (Golden Grange journey — cloned from caseReal)
// ============================================================

// --- Approval/rejection ---

makeApproveRoute('/app-approve2Grass', {
  decisionKey:           'decision1Grass',
  approvedKey:           'caseApprovedGrass',
  agreementStageKey:     'agreementStageGrass',
  reviewNoteKey:         'reviewNoteGrass',
  filteredReviewNoteKey: 'filteredReviewNoteGrass',
  stageKey:              'caseStageGrass',
  statusKey:             'caseStatusGrass',
  tagKey:                'caseStatusTagGrass',
  onApproveRedirect:     '/tasklistStageGrass',
  amendRedirect:         '/Grasslands/caseGrass/amend-confirm',
  returnRedirect:        '/Grasslands/caseGrass/return-confirm',
  defaultRedirect:       '/Grasslands/caseGrass/tasklist-stage',
});

// --- State resets ---

router.get('/resume2Grass', function (req, res) {
  // Returns Grass case (Golden Grange) to 'In review' after a pause or rejection reopen
  req.session.data.caseStageGrass     = 'review';
  req.session.data.caseStatusGrass    = 'In review';
  req.session.data.caseStatusTagGrass = 'govuk-tag govuk-tag--blue';
  res.redirect('/Grasslands/caseGrass/tasklist-stage');
});

router.get('/amendReturn1Grass', function (req, res) {
  // Cancels amend/return flow and restores Grass case (Golden Grange) to 'In review'
  req.session.data.caseStageGrass     = 'review';
  req.session.data.caseStatusGrass    = 'In review';
  req.session.data.caseStatusTagGrass = 'govuk-tag govuk-tag--blue';
  res.redirect('/Grasslands/caseGrass/tasklist-stage');
});

// --- Confirmation gates ---

router.get('/returnConf1Grass', function (req, res) {
  // Proceeds with return if confirmed, otherwise cancels back to tasklist
  if (req.session.data.rConfGrass === 'yes') {
    res.redirect('/Grasslands/caseGrass/tasklist-stage');
  } else {
    res.redirect('/amendReturn1Grass');
  }
});

router.get('/terminateConf1Grass', function (req, res) {
  // Finalises termination if confirmed, otherwise leaves Grass case (Golden Grange) stage unchanged
  if (req.session.data.tConfGrass === 'yes') {
    req.session.data.caseStageGrass     = 'terminate';
    req.session.data.caseStatusGrass    = 'Terminated';
    req.session.data.caseStatusTagGrass = 'govuk-tag govuk-tag--red';
  }
  res.redirect('/Grasslands/caseGrass/tasklist-stage');
});

router.get('/amendConf1Grass', function (req, res) {
  // Proceeds with amendment if confirmed, otherwise cancels back to tasklist
  if (req.session.data.aConfGrass === 'yes') {
    res.redirect('/Grasslands/caseGrass/tasklist-stage');
  } else {
    res.redirect('/amendReturn1Grass');
  }
});

// --- Amendment flow ---

makeAmendRoute('/amend1Grass', {
  decisionKey: 'decisionAmGrass',
  stageKey:    'caseStageGrass',
  statusKey:   'caseStatusGrass',
  tagKey:      'caseStatusTagGrass',
  redirectTo:  '/Grasslands/caseGrass/tasklist-stage',
});

router.get('/amend2Grass', function (req, res) {
  // Closes Grass case (Golden Grange) via amendment submission
  req.session.data.caseStageGrass     = 'amendment_submitted';
  req.session.data.caseStatusGrass    = 'Case close by amendment';
  req.session.data.caseStatusTagGrass = 'govuk-tag govuk-tag--orange';
  res.redirect('/Grasslands/caseGrass/tasklist-stage');
});

// --- Agreement sent ---

makeAgreementSentRoute('/aggSent2Grass', {
  decisionKey:     'decisionAgGrass',
  rawNoteKey:      'agreeNoteGrass',
  filteredNoteKey: 'filteredAggNoteGrass',
  stageKey:        'caseStageGrass',
  statusKey:       'caseStatusGrass',
  tagKey:          'caseStatusTagGrass',
  onSentRedirect:  '/tasklistStageGrass',
  defaultRedirect: '/Grasslands/caseGrass/tasklist-stage',
});

// --- Termination flow ---

router.get('/terminate1Grass', function (req, res) {
  // Begins termination process for Grass case (Golden Grange)
  req.session.data.caseStageGrass     = 'pending-termination';
  req.session.data.caseStatusGrass    = 'Preparing to terminate';
  req.session.data.caseStatusTagGrass = 'govuk-tag govuk-tag--orange';
  res.redirect('/Grasslands/caseGrass/tasklist-stage');
});

router.get('/terminatePrepGrass', function (req, res) {
  // Routes termination preparation outcome: confirm page, end process, or default
  const d = req.session.data;
  switch (d.decisionTrGrass) {
  case 'Terminate agreement':
    d.filteredTrNoteGrass = stripEmptyAndNulls(d.terminateNoteGrass);
    return res.redirect('/Grasslands/caseGrass/terminate-confirm');
  case 'End termination process':
    d.caseStageGrass     = 'pay';
    d.caseStatusGrass    = 'Agreement accepted';
    d.caseStatusTagGrass = 'govuk-tag govuk-tag--green';
    return res.redirect('/Grasslands/caseGrass/tasklist-stage');
  }
  res.redirect('/Grasslands/caseGrass/tasklist-stage');
});

// --- Termination task routes ---

const D2GrassT = '/Grasslands/caseGrass/tasklist-stage';

// Note: original task1TrT2Grass default branch used wrong keys (terminateTagGrass/terminateStatusGrass). Fixed to terminate1TagGrass/terminate1StatusGrass.
makeTaskRoute('/task1TrT2Grass', {
  checkedKey:        'terminateCheckedGrass',
  decisionKey:       'decisionTerminateTask1Grass',
  noteActionKey:     'noteActionTerminateTask1Grass',
  tagKey:            'terminate1TagGrass',
  statusKey:         'terminate1StatusGrass',
  rawNoteKey:        'task1TrNoteGrass',
  filteredNoteKey:   'filteredNote1TrGrass',
  rawNoteKey2:       'task1TrNote2Grass',
  filteredNoteKey2:  'filteredNote1Tr_2Grass',
  outcomes:          TERMINATE_OUTCOMES,
  redirectTo:        D2GrassT,
});

makeTaskRoute('/task2TrT2Grass', {
  decisionKey:       'decisionTerminateTask2Grass',
  noteActionKey:     'noteActionTerminateTask2Grass',
  tagKey:            'terminate2TagGrass',
  statusKey:         'terminate2StatusGrass',
  rawNoteKey:        'task2TrNoteGrass',
  filteredNoteKey:   'filteredNote2TrGrass',
  rawNoteKey2:       'task2TrNote2Grass',
  filteredNoteKey2:  'filteredNote2Tr_2Grass',
  outcomes:          TERMINATE_OUTCOMES,
  redirectTo:        D2GrassT,
});

// --- Task review routes ---

// Note: task5T2Grass and task6T2Grass use 'detailsChecked' (not detailsCheckedGrass) — preserved from original.
makeTaskRoute('/task1T2Grass', {
  checkedKey:        'detailsCheckedGrass',
  decisionKey:       'decisionTask1Grass',
  noteActionKey:     'noteActionTask1Grass',
  tagKey:            'detailsTagGrass',
  statusKey:         'detailsStatusGrass',
  rawNoteKey:        'task1NoteGrass',
  filteredNoteKey:   'filteredNote1Grass',
  rawNoteKey2:       'task1Note2Grass',
  filteredNoteKey2:  'filteredNote1_2Grass',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2GrassT,
});

makeTaskRoute('/task2T2Grass', {
  checkedKey:        'detailsCheckedGrass',
  decisionKey:       'decisionTask2Grass',
  noteActionKey:     'noteActionTask2Grass',
  tagKey:            'calcsTagGrass',
  statusKey:         'calcsStatusGrass',
  rawNoteKey:        'task2NoteGrass',
  filteredNoteKey:   'filteredNote2Grass',
  rawNoteKey2:       'task2Note2Grass',
  filteredNoteKey2:  'filteredNote2_2Grass',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2GrassT,
});

makeTaskRoute('/task3T2Grass', {
  checkedKey:        'detailsCheckedGrass',
  decisionKey:       'decisionTask3Grass',
  noteActionKey:     'noteActionTask3Grass',
  tagKey:            'sssiTagGrass',
  statusKey:         'sssiStatusGrass',
  rawNoteKey:        'task3NoteGrass',
  filteredNoteKey:   'filteredNote3Grass',
  rawNoteKey2:       'task3Note2Grass',
  filteredNoteKey2:  'filteredNote3_2Grass',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2GrassT,
});

makeTaskRoute('/task5T2Grass', {
  checkedKey:        'detailsCheckedGrass',
  decisionKey:       'decisionTask5Grass',
  noteActionKey:     'noteActionTask5Grass',
  tagKey:            'paymentTagGrass',
  statusKey:         'paymentStatusGrass',
  rawNoteKey:        'task5NoteGrass',
  filteredNoteKey:   'filteredNote5Grass',
  rawNoteKey2:       'task5Note2Grass',
  filteredNoteKey2:  'filteredNote5_2Grass',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2GrassT,
});

makeTaskRoute('/task6T2Grass', {
  checkedKey:        'detailsCheckedGrass',
  decisionKey:       'decisionTask6Grass',
  noteActionKey:     'noteActionTask6Grass',
  tagKey:            'budgetTagGrass',
  statusKey:         'budgetStatusGrass',
  rawNoteKey:        'task6NoteGrass',
  filteredNoteKey:   'filteredNote6Grass',
  rawNoteKey2:       'task6Note2Grass',
  filteredNoteKey2:  'filteredNote6_2Grass',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2GrassT,
});

// --- Case assignment ---

router.get('/caselistTeam2Grass', function (req, res) {
  // Marks Grass case (Golden Grange) as assigned and returns to caselist
  req.session.data.caseAssignedGrass = 'yes';
  res.redirect('/Grasslands/caselist');
});

router.get('/setUserFo2Grass', function (req, res) {
  // Assigns finance officer role for Grass case (Golden Grange)
  req.session.data.financeOfficerGrass = 'yes';
  res.redirect('/Grasslands/caseGrass/tasklist-stage');
});

// --- Amendment task routes ---

makeTaskRoute('/task1T2AmGrass', {
  decisionKey:       'decisionTaskAm1Grass',
  noteActionKey:     'noteActionTaskAm1Grass',
  tagKey:            'amend1TagGrass',
  statusKey:         'amend1StatusGrass',
  rawNoteKey:        'task1AmNoteGrass',
  filteredNoteKey:   'filteredNoteAm1Grass',
  rawNoteKey2:       'task1_2AmNoteGrass',
  filteredNoteKey2:  'filteredNoteAm1_2Grass',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2GrassT,
});

makeTaskRoute('/task2T2AmGrass', {
  decisionKey:       'decisionTaskAm2Grass',
  noteActionKey:     'noteActionTaskAm2Grass',
  tagKey:            'amend2TagGrass',
  statusKey:         'amend2StatusGrass',
  rawNoteKey:        'task2AmNoteGrass',
  filteredNoteKey:   'filteredNoteAm2Grass',
  rawNoteKey2:       'task2_2AmNoteGrass',
  filteredNoteKey2:  'filteredNoteAm2_2Grass',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2GrassT,
});

makeTaskRoute('/task3T2AmGrass', {
  decisionKey:       'decisionTaskAm3Grass',
  noteActionKey:     'noteActionTaskAm3Grass',
  tagKey:            'amend3TagGrass',
  statusKey:         'amend3StatusGrass',
  rawNoteKey:        'task3AmNoteGrass',
  filteredNoteKey:   'filteredNoteAm3Grass',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2GrassT,
});

makeTaskRoute('/task4T2AmGrass', {
  decisionKey:       'decisionTaskAm4Grass',
  noteActionKey:     'noteActionTaskAm4Grass',
  tagKey:            'amend4TagGrass',
  statusKey:         'amend4StatusGrass',
  rawNoteKey:        'task4NoteGrass',
  filteredNoteKey:   'filteredNoteAm4Grass',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2GrassT,
});

// --- Agreement progression ---

router.get('/agreementStage2Grass', function (req, res) {
  // Unlocks the agreement tab in the Grass case (Golden Grange) navigation
  req.session.data.agreementStageGrass = 'yes';
  res.redirect('/Grasslands/caselist');
});

// --- Agreement task routes ---

makeTaskRoute('/task1AgT2Grass', {
  checkedKey:        'AgreeCheckedGrass',
  decisionKey:       'decisionAgreeTask1Grass',
  noteActionKey:     'noteActionAgreeTask1Grass',
  tagKey:            'agreeTagGrass',
  statusKey:         'agreeStatusGrass',
  rawNoteKey:        'task1ANoteGrass',
  filteredNoteKey:   'filteredNote1AGrass',
  rawNoteKey2:       'task1ANote2Grass',
  filteredNoteKey2:  'filteredNote1A_2Grass',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2GrassT,
});

makeTaskRoute('/task2AgT2Grass', {
  decisionKey:       'decisionAgreeTask2Grass',
  noteActionKey:     'noteActionAgreeTask2Grass',
  tagKey:            'agreeSTagGrass',
  statusKey:         'agreeSStatusGrass',
  rawNoteKey:        'task2ANoteGrass',
  filteredNoteKey:   'filteredNoteA2Grass',
  rawNoteKey2:       'task2ANote2Grass',
  filteredNoteKey2:  'filteredNote2A_2Grass',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2GrassT,
});

// --- Agreement signing ---

router.get('/setAgreeSign2Grass', function (req, res) {
  // Records customer signature and advances Grass case (Golden Grange) status
  req.session.data.caseStatusGrass = 'Agreement accepted';
  res.redirect('/tasklistStageGrass');
});

// --- Stage progression ---

router.get('/startGrass', function (req, res) {
  // Resets Grass case (Golden Grange) to the start stage (used when re-entering a completed case)
  req.session.data.caseStageGrass     = 'start';
  req.session.data.caseStatusGrass    = 'Application received';
  req.session.data.caseStatusTagGrass = 'govuk-tag govuk-tag--grey';
  req.session.data.stageCountGrass    = 1;
  res.redirect('/Grasslands/caselist');
});


// Grass case (Golden Grange) — same lifecycle pattern as Grass case (Golden Grange) so the first hit
// after clearing data lands on the caselist (with the case row showing 'Application
// received') and subsequent hits walk the case through its stages.
makeStageRoute('/tasklistStageGrass', {
  stageCountKey:    'stageCountGrass',
  stageKey:         'caseStageGrass',
  statusKey:        'caseStatusGrass',
  tagKey:           'caseStatusTagGrass',
  firstRedirect:    '/Grasslands/caselist',
  tasklistRedirect: '/Grasslands/caseGrass/tasklist-stage',
});

// --- 5-month checks ---

router.get('/6month1Grass', function (req, res) {
  // Transitions Grass case (Golden Grange) into the simple single-task 6-month phase
  req.session.data.caseStatusGrass = '6 month checks';
  req.session.data.caseStageGrass  = '6month';
  res.redirect('/Grasslands/caseGrass/tasklist-stage');
});

router.get('/month5_1Grass', function (req, res) {
  // 6-month-check completion step within the Grass case. The base /month5_1
  // it was cloned from has no handler; this keeps the action inside Grasslands
  // (form fields are now Grass-scoped) and returns to the case tasklist.
  res.redirect('/Grasslands/caseGrass/tasklist-stage');
});

router.get('/6month1FullGrass', function (req, res) {
  // Transitions Grass case (Golden Grange) into the FULL 6-month phase
  // (5 tasks: AAC re-run, AAC review, management control, Siti Tenure, LPIS)
  // Per draft content for FGP-1109.
  req.session.data.caseStatusGrass = '6 month checks (full)';
  req.session.data.caseStageGrass  = '6month-full';
  res.redirect('/Grasslands/caseGrass/tasklist-stage');
});

makeTaskRoute('/task6m1Grass', {
  decisionKey:       'decisionTask1mGrass',
  noteActionKey:     'noteActionTask1mGrass',
  tagKey:            'month5_1TagGrass',
  statusKey:         'month5_1StatusGrass',
  rawNoteKey:        'task1mNoteGrass',
  filteredNoteKey:   'filteredNote1mGrass',
  rawNoteKey2:       'task1mNote2Grass',
  filteredNoteKey2:  'filteredNote1m_2Grass',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2GrassT,
});

makeTaskRoute('/task5m2Grass', {
  decisionKey:       'decisionTask2mGrass',
  noteActionKey:     'noteActionTask2mGrass',
  tagKey:            'month5_2TagGrass',
  statusKey:         'month5_2StatusGrass',
  rawNoteKey:        'task2mNoteGrass',
  filteredNoteKey:   'filteredNote2mGrass',
  rawNoteKey2:       'task2mNote2Grass',
  filteredNoteKey2:  'filteredNote2m_2Grass',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2GrassT,
});

makeTaskRoute('/task5m3Grass', {
  decisionKey:       'decisionTask3mGrass',
  noteActionKey:     'noteActionTask3mGrass',
  tagKey:            'month5_3TagGrass',
  statusKey:         'month5_3StatusGrass',
  rawNoteKey:        'task3mNoteGrass',
  filteredNoteKey:   'filteredNote3mGrass',
  rawNoteKey2:       'task3mNote2Grass',
  filteredNoteKey2:  'filteredNote3m_2Grass',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2GrassT,
});

makeTaskRoute('/task5m4Grass', {
  decisionKey:       'decisionTask4mGrass',
  noteActionKey:     'noteActionTask4mGrass',
  tagKey:            'month5_4TagGrass',
  statusKey:         'month5_4StatusGrass',
  rawNoteKey:        'task4mNoteGrass',
  filteredNoteKey:   'filteredNote4mGrass',
  rawNoteKey2:       'task4mNote2Grass',
  filteredNoteKey2:  'filteredNote4m_2Grass',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2GrassT,
});

makeTaskRoute('/task5m5Grass', {
  decisionKey:       'decisionTask5mGrass',
  noteActionKey:     'noteActionTask5mGrass',
  tagKey:            'month5_5TagGrass',
  statusKey:         'month5_5StatusGrass',
  rawNoteKey:        'task5mNoteGrass',
  filteredNoteKey:   'filteredNote5mGrass',
  rawNoteKey2:       'task5mNote2Grass',
  filteredNoteKey2:  'filteredNote5m_2Grass',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2GrassT,
});

makeTaskRoute('/task5m6Grass', {
  decisionKey:       'decisionTask6mGrass',
  noteActionKey:     'noteActionTask6mGrass',
  tagKey:            'month5_6TagGrass',
  statusKey:         'month5_6StatusGrass',
  rawNoteKey:        'task6mNoteGrass',
  filteredNoteKey:   'filteredNote6mGrass',
  rawNoteKey2:       'task6mNote2Grass',
  filteredNoteKey2:  'filteredNote6m_2Grass',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2GrassT,
});

// --- Utility routes ---


router.get('/endTerminateGrass', function (req, res) {
  // Ends termination process and restores Grass case (Golden Grange) to 'Agreement accepted' if confirmed
  if (req.session.data.terminateDecisionGrass === 'yes') {
    req.session.data.caseStageGrass     = 'pay';
    req.session.data.caseStatusGrass    = 'Agreement accepted';
    req.session.data.caseStatusTagGrass = 'govuk-tag govuk-tag--green';
  }
  res.redirect('/Grasslands/caseGrass/tasklist-stage');
});


// ============================================================
// FRPS-D2/case3 routes
// ============================================================

// --- Case initialisation ---

router.get('/case3-1', function (req, res) {
  // Creates the linked case record and returns to caselist
  req.session.data.case397 = 'yes';
  res.redirect('/FRPS-D2/caselist');
});

router.get('/case100310', function (req, res) {
  // Opens the linked case in 'return' stage (initial entry point)
  req.session.data.caseStageC3 = 'return';
  res.redirect('/FRPS-D2/case3/tasklist-stage');
});

// --- Approval/rejection ---

makeApproveRoute('/app-approve2C3', {
  decisionKey:           'decision1C3',
  approvedKey:           'caseApprovedC3',
  agreementStageKey:     'agreementStageC3',
  reviewNoteKey:         'reviewNoteC3',
  filteredReviewNoteKey: 'filteredReviewNoteC3',
  stageKey:              'caseStageC3',
  statusKey:             'caseStatusC3',
  tagKey:                'caseStatusTagC3',
  onApproveRedirect:     '/tasklistStage2C3',
  amendRedirect:         '/FRPS-D2/case3/amend-confirm',
  returnRedirect:        '/FRPS-D2/case3/return-confirm',
  defaultRedirect:       '/FRPS-D2/case3/tasklist-stage',
});

// --- State resets ---

router.get('/resume2C3', function (req, res) {
  // Returns case3 to 'In review' after a pause or rejection reopen
  req.session.data.caseStageC3     = 'review';
  req.session.data.caseStatusC3    = 'In review';
  req.session.data.caseStatusTagC3 = 'govuk-tag govuk-tag--blue';
  res.redirect('/FRPS-D2/case3/tasklist-stage');
});

router.get('/amendReturn1C3', function (req, res) {
  // Cancels amend/return flow and restores case3 to 'In review'
  req.session.data.caseStageC3     = 'review';
  req.session.data.caseStatusC3    = 'In review';
  req.session.data.caseStatusTagC3 = 'govuk-tag govuk-tag--blue';
  res.redirect('/FRPS-D2/case3/tasklist-stage');
});

// --- Confirmation gates ---

router.get('/returnConf1C3', function (req, res) {
  // Proceeds with return if confirmed, otherwise cancels back to tasklist
  if (req.session.data.rConfC3 === 'yes') {
    res.redirect('/FRPS-D2/case3/tasklist-stage');
  } else {
    res.redirect('/amendReturn1C3');
  }
});

router.get('/terminateConf1C3', function (req, res) {
  // Finalises termination if confirmed, otherwise leaves case3 stage unchanged
  if (req.session.data.tConfC3 === 'yes') {
    req.session.data.caseStageC3     = 'terminate';
    req.session.data.caseStatusC3    = 'Terminated';
    req.session.data.caseStatusTagC3 = 'govuk-tag govuk-tag--red';
  }
  res.redirect('/FRPS-D2/case3/tasklist-stage');
});

router.get('/amendConf1C3', function (req, res) {
  // Proceeds with amendment if confirmed, otherwise cancels back to tasklist
  if (req.session.data.aConfC3 === 'yes') {
    res.redirect('/FRPS-D2/case3/tasklist-stage');
  } else {
    res.redirect('/amendReturn1C3');
  }
});

// --- Amendment flow ---

makeAmendRoute('/amend1C3', {
  decisionKey: 'decisionAmC3',
  stageKey:    'caseStageC3',
  statusKey:   'caseStatusC3',
  tagKey:      'caseStatusTagC3',
  redirectTo:  '/FRPS-D2/case3/tasklist-stage',
});

router.get('/amend2C3', function (req, res) {
  // Closes case3 via amendment submission
  req.session.data.caseStageC3     = 'amendment_submitted';
  req.session.data.caseStatusC3    = 'Case close by amendment';
  req.session.data.caseStatusTagC3 = 'govuk-tag govuk-tag--orange';
  res.redirect('/FRPS-D2/case3/tasklist-stage');
});

// --- Agreement sent ---

makeAgreementSentRoute('/aggSent2C3', {
  decisionKey:     'decisionAgC3',
  rawNoteKey:      'agreeNoteC3',
  filteredNoteKey: 'filteredAggNoteC3',
  stageKey:        'caseStageC3',
  statusKey:       'caseStatusC3',
  tagKey:          'caseStatusTagC3',
  onSentRedirect:  '/tasklistStage2C3',
  defaultRedirect: '/FRPS-D2/case3/tasklist-stage',
});

// --- Termination flow ---

router.get('/terminate1C3', function (req, res) {
  // Begins termination process for case3
  req.session.data.caseStageC3     = 'pending-termination';
  req.session.data.caseStatusC3    = 'Preparing to terminate';
  req.session.data.caseStatusTagC3 = 'govuk-tag govuk-tag--orange';
  res.redirect('/FRPS-D2/case3/tasklist-stage');
});

router.get('/terminatePrepC3', function (req, res) {
  // Routes termination preparation outcome: confirm page, end process, or default
  const d = req.session.data;
  switch (d.decisionTrC3) {
  case 'Terminate agreement':
    d.filteredTrNoteC3 = stripEmptyAndNulls(d.terminateNoteC3);
    return res.redirect('/FRPS-D2/case3/terminate-confirm');
  case 'End termination process':
    d.caseStageC3     = 'pay';
    d.caseStatusC3    = 'Agreement accepted';
    d.caseStatusTagC3 = 'govuk-tag govuk-tag--green';
    return res.redirect('/FRPS-D2/case3/tasklist-stage');
  }
  res.redirect('/FRPS-D2/case3/tasklist-stage');
});

// --- Termination task routes ---

const D2C3T = '/FRPS-D2/case3/tasklist-stage';

// Note: original task1TrT2C3 default branch used wrong keys (terminateTagC3/terminateStatusC3). Fixed to terminate1TagC3/terminate1StatusC3.
makeTaskRoute('/task1TrT2C3', {
  checkedKey:        'terminateCheckedC3',
  decisionKey:       'decisionTerminateTask1C3',
  noteActionKey:     'noteActionTerminateTask1C3',
  tagKey:            'terminate1TagC3',
  statusKey:         'terminate1StatusC3',
  rawNoteKey:        'task1TrNoteC3',
  filteredNoteKey:   'filteredNote1TrC3',
  rawNoteKey2:       'task1TrNote2C3',
  filteredNoteKey2:  'filteredNote1Tr_2C3',
  outcomes:          TERMINATE_OUTCOMES,
  redirectTo:        D2C3T,
});

makeTaskRoute('/task2TrT2C3', {
  decisionKey:       'decisionTerminateTask2C3',
  noteActionKey:     'noteActionTerminateTask2C3',
  tagKey:            'terminate2TagC3',
  statusKey:         'terminate2StatusC3',
  rawNoteKey:        'task2TrNoteC3',
  filteredNoteKey:   'filteredNote2TrC3',
  rawNoteKey2:       'task2TrNote2C3',
  filteredNoteKey2:  'filteredNote2Tr_2C3',
  outcomes:          TERMINATE_OUTCOMES,
  redirectTo:        D2C3T,
});

// --- Task review routes ---

// Note: task5T2C3 and task6T2C3 use 'detailsChecked' (not detailsCheckedC3) — preserved from original.
makeTaskRoute('/task1T2C3', {
  checkedKey:        'detailsCheckedC3',
  decisionKey:       'decisionTask1C3',
  noteActionKey:     'noteActionTask1C3',
  tagKey:            'detailsTagC3',
  statusKey:         'detailsStatusC3',
  rawNoteKey:        'task1NoteC3',
  filteredNoteKey:   'filteredNote1C3',
  rawNoteKey2:       'task1Note2C3',
  filteredNoteKey2:  'filteredNote1_2C3',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2C3T,
});

makeTaskRoute('/task2T2C3', {
  checkedKey:        'detailsCheckedC3',
  decisionKey:       'decisionTask2C3',
  noteActionKey:     'noteActionTask2C3',
  tagKey:            'calcsTagC3',
  statusKey:         'calcsStatusC3',
  rawNoteKey:        'task2NoteC3',
  filteredNoteKey:   'filteredNote2C3',
  rawNoteKey2:       'task2Note2C3',
  filteredNoteKey2:  'filteredNote2_2C3',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2C3T,
});

makeTaskRoute('/task3T2C3', {
  checkedKey:        'detailsCheckedC3',
  decisionKey:       'decisionTask3C3',
  noteActionKey:     'noteActionTask3C3',
  tagKey:            'sssiTagC3',
  statusKey:         'sssiStatusC3',
  rawNoteKey:        'task3NoteC3',
  filteredNoteKey:   'filteredNote3C3',
  rawNoteKey2:       'task3Note2C3',
  filteredNoteKey2:  'filteredNote3_2C3',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2C3T,
});

makeTaskRoute('/task5T2C3', {
  checkedKey:        'detailsChecked',
  decisionKey:       'decisionTask5C3',
  noteActionKey:     'noteActionTask5C3',
  tagKey:            'paymentTagC3',
  statusKey:         'paymentStatusC3',
  rawNoteKey:        'task5NoteC3',
  filteredNoteKey:   'filteredNote5C3',
  rawNoteKey2:       'task5Note2C3',
  filteredNoteKey2:  'filteredNote5_2C3',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2C3T,
});

makeTaskRoute('/task6T2C3', {
  checkedKey:        'detailsChecked',
  decisionKey:       'decisionTask6C3',
  noteActionKey:     'noteActionTask6C3',
  tagKey:            'budgetTagC3',
  statusKey:         'budgetStatusC3',
  rawNoteKey:        'task6NoteC3',
  filteredNoteKey:   'filteredNote6C3',
  rawNoteKey2:       'task6Note2C3',
  filteredNoteKey2:  'filteredNote6_2C3',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2C3T,
});

// --- Case assignment ---

router.get('/caselistTeam2C3', function (req, res) {
  // Marks case3 as assigned and returns to caselist
  req.session.data.caseAssignedC3 = 'yes';
  res.redirect('/FRPS-D2/caselist');
});

router.get('/setUserFo2C3', function (req, res) {
  // Assigns finance officer role for case3
  req.session.data.financeOfficerC3 = 'yes';
  res.redirect('/FRPS-D2/case3/tasklist-stage');
});

// --- Amendment task routes ---

makeTaskRoute('/task1T2AmC3', {
  decisionKey:       'decisionTaskAm1C3',
  noteActionKey:     'noteActionTaskAm1C3',
  tagKey:            'amend1TagC3',
  statusKey:         'amend1StatusC3',
  rawNoteKey:        'task1AmNoteC3',
  filteredNoteKey:   'filteredNoteAm1C3',
  rawNoteKey2:       'task1_2AmNoteC3',
  filteredNoteKey2:  'filteredNoteAm1_2C3',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2C3T,
});

makeTaskRoute('/task2T2AmC3', {
  decisionKey:       'decisionTaskAm2C3',
  noteActionKey:     'noteActionTaskAm2C3',
  tagKey:            'amend2TagC3',
  statusKey:         'amend2StatusC3',
  rawNoteKey:        'task2AmNoteC3',
  filteredNoteKey:   'filteredNoteAm2C3',
  rawNoteKey2:       'task2_2AmNoteC3',
  filteredNoteKey2:  'filteredNoteAm2_2C3',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2C3T,
});

makeTaskRoute('/task3T2AmC3', {
  decisionKey:       'decisionTaskAm3C3',
  noteActionKey:     'noteActionTaskAm3C3',
  tagKey:            'amend3TagC3',
  statusKey:         'amend3StatusC3',
  rawNoteKey:        'task3AmNoteC3',
  filteredNoteKey:   'filteredNoteAm3C3',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2C3T,
});

// --- Agreement progression ---

router.get('/agreementStage2C3', function (req, res) {
  // Unlocks the agreement tab in the case3 navigation
  req.session.data.agreementStage = 'yes';
  res.redirect('/FRPS-D2/caselist');
});

// --- Agreement task routes ---

makeTaskRoute('/task1AgT2C3', {
  checkedKey:        'AgreeCheckedC3',
  decisionKey:       'decisionAgreeTask1C3',
  noteActionKey:     'noteActionAgreeTask1C3',
  tagKey:            'agreeTagC3',
  statusKey:         'agreeStatusC3',
  rawNoteKey:        'task1ANoteC3',
  filteredNoteKey:   'filteredNote1AC3',
  rawNoteKey2:       'task1ANote2C3',
  filteredNoteKey2:  'filteredNote1A_2C3',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2C3T,
});

makeTaskRoute('/task2AgT2C3', {
  decisionKey:       'decisionAgreeTask2C3',
  noteActionKey:     'noteActionAgreeTask2C3',
  tagKey:            'agreeSTagC3',
  statusKey:         'agreeSStatusC3',
  rawNoteKey:        'task2ANoteC3',
  filteredNoteKey:   'filteredNoteA2C3',
  rawNoteKey2:       'task2ANote2C3',
  filteredNoteKey2:  'filteredNote2A_2C3',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2C3T,
});

// --- Agreement signing ---

router.get('/setAgreeSign2C3', function (req, res) {
  // Records customer signature and advances case3 status
  req.session.data.caseStatusC3 = 'Agreement accepted';
  res.redirect('/tasklistStage2C3');
});

// --- Stage progression ---

router.get('/startC3', function (req, res) {
  // Resets case3 to the start stage (used when re-entering a completed case)
  req.session.data.caseStageC3     = 'start';
  req.session.data.caseStatusC3    = 'Application received';
  req.session.data.caseStatusTagC3 = 'govuk-tag govuk-tag--grey';
  req.session.data.stageCountC3    = 1;
  res.redirect('/FRPS-D2/caselist');
});

makeStageRoute('/tasklistStage2C3', {
  stageCountKey:    'stageCountC3',
  stageKey:         'caseStageC3',
  statusKey:        'caseStatusC3',
  tagKey:           'caseStatusTagC3',
  firstRedirect:    '/FRPS-D2/caselist',
  tasklistRedirect: '/FRPS-D2/case3/tasklist-stage',
});

// --- 5-month checks ---

router.get('/5month1C3', function (req, res) {
  // Transitions case3 into the 5-month check phase
  req.session.data.caseStatusC3 = '5 month checks';
  req.session.data.caseStageC3  = '5month';
  res.redirect('/FRPS-D2/case3/tasklist-stage');
});

makeTaskRoute('/task5m1C3', {
  decisionKey:       'decisionTask1mC3',
  noteActionKey:     'noteActionTask1mC3',
  tagKey:            'month5_1TagC3',
  statusKey:         'month5_1StatusC3',
  rawNoteKey:        'task1mNoteC3',
  filteredNoteKey:   'filteredNote1mC3',
  rawNoteKey2:       'task1mNote2C3',
  filteredNoteKey2:  'filteredNote1m_2C3',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2C3T,
});

makeTaskRoute('/task5m2C3', {
  decisionKey:       'decisionTask2mC3',
  noteActionKey:     'noteActionTask2mC3',
  tagKey:            'month5_2TagC3',
  statusKey:         'month5_2StatusC3',
  rawNoteKey:        'task2mNoteC3',
  filteredNoteKey:   'filteredNote2mC3',
  rawNoteKey2:       'task2mNote2C3',
  filteredNoteKey2:  'filteredNote2m_2C3',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2C3T,
});

makeTaskRoute('/task5m3C3', {
  decisionKey:       'decisionTask3mC3',
  noteActionKey:     'noteActionTask3mC3',
  tagKey:            'month5_3TagC3',
  statusKey:         'month5_3StatusC3',
  rawNoteKey:        'task3mNoteC3',
  filteredNoteKey:   'filteredNote3mC3',
  rawNoteKey2:       'task3mNote2C3',
  filteredNoteKey2:  'filteredNote3m_2C3',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2C3T,
});

makeTaskRoute('/task5m4C3', {
  decisionKey:       'decisionTask4mC3',
  noteActionKey:     'noteActionTask4mC3',
  tagKey:            'month5_4TagC3',
  statusKey:         'month5_4StatusC3',
  rawNoteKey:        'task4mNoteC3',
  filteredNoteKey:   'filteredNote4mC3',
  rawNoteKey2:       'task4mNote2C3',
  filteredNoteKey2:  'filteredNote4m_2C3',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2C3T,
});

makeTaskRoute('/task5m5C3', {
  decisionKey:       'decisionTask5mC3',
  noteActionKey:     'noteActionTask5mC3',
  tagKey:            'month5_5TagC3',
  statusKey:         'month5_5StatusC3',
  rawNoteKey:        'task5mNoteC3',
  filteredNoteKey:   'filteredNote5mC3',
  rawNoteKey2:       'task5mNote2C3',
  filteredNoteKey2:  'filteredNote5m_2C3',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2C3T,
});

makeTaskRoute('/task5m6C3', {
  decisionKey:       'decisionTask6mC3',
  noteActionKey:     'noteActionTask6mC3',
  tagKey:            'month5_6TagC3',
  statusKey:         'month5_6StatusC3',
  rawNoteKey:        'task6mNoteC3',
  filteredNoteKey:   'filteredNote6mC3',
  rawNoteKey2:       'task6mNote2C3',
  filteredNoteKey2:  'filteredNote6m_2C3',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2C3T,
});

// --- FRPS-D2 user management: make Create user / team / role persist in-session ---
// Each form posts to its list page; we append the submitted item to a session
// array that the list template renders after the seeded rows, then redirect (GET).
function umArr (v) {
  return [].concat(v || []).filter(function (x) { return x && x !== '_unchecked' })
}

router.post('/FRPS-D2/UM2/users', function (req, res) {
  const d = req.session.data
  d.umUsers = d.umUsers || []
  d.umUsers.push({
    name:        req.body.name || 'New user',
    email:       req.body.email || '',
    teams:       umArr(req.body.teams),
    accessRole:  req.body.accessRole || 'Caseworker',
    mgrScope:    req.body.mgrScope || '',
    specialisms: umArr(req.body.specialisms),
    schemeRoles: umArr(req.body.createSchemeRoles)
  })
  res.redirect('/FRPS-D2/UM2/users')
})

router.post('/FRPS-D2/UM2/teams', function (req, res) {
  const d = req.session.data
  d.umTeams = d.umTeams || []
  d.umTeams.push({
    name:  req.body.name || 'New team',
    lead:  req.body.lead || '',
    scope: req.body.scope || ''
  })
  res.redirect('/FRPS-D2/UM2/teams')
})

router.post('/FRPS-D2/UM2/scheme-roles', function (req, res) {
  const d = req.session.data
  d.umRoles = d.umRoles || []
  d.umRoles.push({
    code:        req.body.code || 'NEW_ROLE',
    description: req.body.description || '',
    assignable:  req.body.assignable || 'Yes'
  })
  res.redirect('/FRPS-D2/UM2/scheme-roles')
})

// Change links on the user (martin) and team detail pages. Each saves the new
// value to session and returns to the detail page, which renders from session
// with a fallback to the seeded default.
router.post('/FRPS-D2/UM2/change-status', function (req, res) {
  req.session.data.rsStatus = req.body.rsStatus || 'Active'
  res.redirect('/FRPS-D2/UM2/martin')
})

router.post('/FRPS-D2/UM2/change-teams', function (req, res) {
  req.session.data.rsTeams = req.body.rsTeams || 'Team A'
  res.redirect('/FRPS-D2/UM2/martin')
})

router.post('/FRPS-D2/UM2/change-access-role', function (req, res) {
  req.session.data.rsRole = req.body.rsRole || 'Caseworker'
  req.session.data.rsScope = req.body.rsScope || ''
  res.redirect('/FRPS-D2/UM2/martin')
})

router.post('/FRPS-D2/UM2/change-specialisms', function (req, res) {
  const list = umArr(req.body.specialisms)
  req.session.data.rsSpecialisms = list.length ? list.join(', ') : '—'
  res.redirect('/FRPS-D2/UM2/martin')
})

router.post('/FRPS-D2/UM2/change-scheme-roles', function (req, res) {
  const list = umArr(req.body.rsSchemeRoles)
  req.session.data.rsSchemeRoles = list.length ? list.join(', ') : '—'
  // Persist the optional start/end date for each selected role.
  const dates = {}
  list.forEach(function (code) {
    dates[code] = { start: req.body['start-' + code] || '', end: req.body['end-' + code] || '' }
  })
  req.session.data.rsRoleDates = dates
  res.redirect('/FRPS-D2/UM2/martin')
})

// R Singh detail — precompute the scheme roles with their persisted dates so the
// page can list each role with its "from/to" without splitting strings in the view.
router.get('/FRPS-D2/UM2/martin', function (req, res) {
  const d = req.session.data || {}
  const codes = (d.rsSchemeRoles || 'PMF_READ, PMF_WRITE, BN_TAG_CHECKER').split(', ')
  const rd = d.rsRoleDates || {}
  const rsRoleList = codes.filter(function (c) { return c && c !== '—' }).map(function (c) {
    return { code: c, start: (rd[c] || {}).start || '', end: (rd[c] || {}).end || '' }
  })
  res.render('FRPS-D2/UM2/martin', { rsRoleList: rsRoleList })
})

// Created-user detail — a real per-user page (created users no longer link to the
// R Singh reference page). Reads the chosen user out of the session by index.
router.get('/FRPS-D2/UM2/user', function (req, res) {
  const users = (req.session.data && req.session.data.umUsers) || []
  const u = users[parseInt(req.query.i, 10)]
  if (!u) return res.redirect('/FRPS-D2/UM2/users')
  res.render('FRPS-D2/UM2/user', { u: u })
})

router.post('/FRPS-D2/UM2/change-lead', function (req, res) {
  req.session.data.taLead = req.body.taLead || 'M Walker'
  res.redirect('/FRPS-D2/UM2/team')
})

router.post('/FRPS-D2/UM2/change-scheme-scope', function (req, res) {
  req.session.data.taScope = req.body.taScope || 'SFI'
  res.redirect('/FRPS-D2/UM2/team')
})

// Team membership actions. Added members start with no open cases, so they can
// be removed directly; seeded members have open cases and show a reassign note
// instead of a Remove button. Delete is only offered when no members/cases remain.
router.post('/FRPS-D2/UM2/add-member', function (req, res) {
  const d = req.session.data
  d.taMembers = d.taMembers || []
  if (req.body.member) d.taMembers.push({ name: req.body.member })
  res.redirect('/FRPS-D2/UM2/team')
})

router.post('/FRPS-D2/UM2/remove-member', function (req, res) {
  const d = req.session.data
  const i = parseInt(req.body.index, 10)
  if (d.taMembers && i >= 0 && i < d.taMembers.length) d.taMembers.splice(i, 1)
  res.redirect('/FRPS-D2/UM2/team')
})

router.post('/FRPS-D2/UM2/delete-team', function (req, res) {
  // Only reachable when the team has no members and no open cases.
  res.redirect('/FRPS-D2/UM2/teams')
})

// --- Utility routes ---

router.get('/caselistResults1', function (req, res) {
  // Marks linked case results as visible and returns to caselist
  req.session.data.linkedCase  = 'yes';
  req.session.data.caseResults = 'yes';
  res.redirect('/FRPS-D2/caselist');
});

router.get('/endTerminateC3', function (req, res) {
  // Ends termination process and restores case3 to 'Agreement accepted' if confirmed
  if (req.session.data.terminateDecision === 'yes') {
    req.session.data.caseStageC3     = 'pay';
    req.session.data.caseStatusC3    = 'Agreement accepted';
    req.session.data.caseStatusTagC3 = 'govuk-tag govuk-tag--green';
  }
  res.redirect('/FRPS-D2/case3/tasklist-stage');
});


// ============================================================
// GrassMVP grant type — full independent clone of the Grasslands area
// (own views/GrassMVP/ folder, data/grassmvp-*.js, MVP scope suffix).
// Starting point for the Grasslands MVP; isolated from Grasslands.
// ============================================================

const grassmvpTeamsPath = path.join(__dirname, 'data', 'grassmvp-teams.js')
router.use(function (req, res, next) {
  delete require.cache[require.resolve(grassmvpTeamsPath)]
  const gt = require(grassmvpTeamsPath)
  res.locals.grassmvpTeams = gt.teams
  res.locals.grassmvpTeamNames = gt.nameById
  next()
})

// ----- Launcher -----
router.get('/grassmvpApplication', function (req, res) {
  req.session.data.largeCase = 'mvp';
  req.session.data.mvpCalcVariant = 'new';
  res.redirect('/tasklistStageMVP');
});

// Same case, but the nav's Application / Calculations links point at the
// all-Grasslands-actions example (application-actions / calculations-actions).
router.get('/grassmvpActionsApplication', function (req, res) {
  req.session.data.largeCase = 'mvp';
  req.session.data.mvpCalcVariant = 'actions';
  res.redirect('/tasklistStageMVP');
});

// Same case, but the nav's Application / Calculations links point at the
// 10-parcel large-case example (application-large / calculations-large).
router.get('/grassmvpLargeApplication', function (req, res) {
  req.session.data.largeCase = 'mvp';
  req.session.data.mvpCalcVariant = 'large';
  res.redirect('/tasklistStageMVP');
});

// Same case again, with the nav pointing at the 5-parcel medium-case example
// (application-medium / calculations-medium — no parcel search or filters).
router.get('/grassmvpMediumApplication', function (req, res) {
  req.session.data.largeCase = 'mvp';
  req.session.data.mvpCalcVariant = 'medium';
  res.redirect('/tasklistStageMVP');
});

// TEMPORARY (index shortcut): the medium case already started ('In review',
// as if Start had been pressed), opened straight on the ponds task variant A.
// stageCountMVP = 2 keeps /tasklistStageMVP stepping on from review as normal.
router.get('/grassmvpMediumPonds', function (req, res) {
  const d = req.session.data;
  d.largeCase = 'mvp';
  d.mvpCalcVariant = 'medium';
  d.stageCountMVP = 2;
  d.caseStageMVP = 'review';
  d.caseStatusMVP = 'In review';
  d.caseStatusTagMVP = 'govuk-tag govuk-tag--blue';
  res.redirect('/GrassMVP/caseMVP/task-d_a');
});


// ----- Caselist data + helpers + My cases -----
// ----- GrassMVP caselist data + routes -----
// Cases live in data/grassmvp-cases.js (reloaded per request so edits show
// live). Routes filter (My / team context / Completed) + paginate, then pass a
// `view` object to the template.
const grassmvpCasesPath = path.join(__dirname, 'data', 'grassmvp-cases.js')
function loadMVPCases () {
  delete require.cache[require.resolve(grassmvpCasesPath)]
  return require(grassmvpCasesPath).cases
}
const MVP_COMPLETED = ['Agreement accepted', 'Rejected', 'Withdrawn']

// Resolve + persist the selected context. The "Switch team" selector posts
// ?ctx=A|B|C|all; otherwise the session's last choice is used (default Team A).
function mvpCtx (req) {
  const valid = ['A', 'B', 'C', 'all']
  if (valid.indexOf(req.query.ctx) !== -1) req.session.data.mvpCtx = req.query.ctx
  const stored = req.session.data.mvpCtx
  return valid.indexOf(stored) !== -1 ? stored : 'A'
}
function mvpPaginate (rows, page) {
  const pageSize = 20
  const total = rows.length
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  let p = (page && page > 0) ? page : 1
  if (p > totalPages) p = totalPages
  const startIdx = (p - 1) * pageSize
  const endIdx = Math.min(startIdx + pageSize, total)
  return { rows: rows.slice(startIdx, endIdx), page: p, totalPages: totalPages, total: total, startIdx: startIdx, endIdx: endIdx }
}
function mvpCtxFilter (cases, ctx) {
  return ctx === 'all' ? cases : cases.filter(function (c) { return c.team === ctx })
}

// ----- Sorting (server-side, applied to the WHOLE filtered set before
// pagination, so clicking a column header re-sorts every case in the tab, not
// just the 20 on the current page). Default: submitted ascending — oldest to
// newest ("by age"). -----
const MVP_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
function mvpDateVal (s) {
  const parts = String(s || '').trim().split(/\s+/)
  if (parts.length !== 3) return 0
  const d = parseInt(parts[0], 10)
  const m = MVP_MONTHS.indexOf(parts[1])
  const y = parseInt(parts[2], 10)
  if (isNaN(d) || m === -1 || isNaN(y)) return 0
  return new Date(y, m, d).getTime()
}
const MVP_SORT_KEYS = ['id', 'business', 'sbi', 'submitted', 'value', 'status', 'stage', 'assignee']
function mvpSortState (req) {
  let sort = req.query.sort
  if (MVP_SORT_KEYS.indexOf(sort) === -1) sort = 'submitted' // default: by age
  const dir = req.query.dir === 'desc' ? 'desc' : 'asc'        // default: oldest first
  return { sort: sort, dir: dir }
}
function mvpSortRows (rows, state, req) {
  const factor = state.dir === 'desc' ? -1 : 1
  const key = state.sort
  return rows.slice().sort(function (a, b) {
    if (key === 'submitted') {
      return (mvpDateVal(a.submitted) - mvpDateVal(b.submitted)) * factor
    }
    if (key === 'value') {
      return ((a.valueK || 0) - (b.valueK || 0)) * factor
    }
    if (key === 'stage') {
      // Pipeline order (Application < Agreement < Payments), not alphabetical.
      // Only MVP rows carry `stage`; elsewhere every row ranks equal (no-op).
      return (mvpStageRank(a) - mvpStageRank(b)) * factor
    }
    let av = key === 'status' ? mvpEffStatus(a, req) : a[key]
    let bv = key === 'status' ? mvpEffStatus(b, req) : b[key]
    av = String(av || '').toLowerCase()
    bv = String(bv || '').toLowerCase()
    if (av < bv) return -1 * factor
    if (av > bv) return 1 * factor
    return 0
  })
}
// Sort the full filtered set, paginate, and attach the active sort state so the
// template can render header links + aria-sort and keep sort across page links.
function mvpBuildView (rows, req) {
  const sortState = mvpSortState(req)
  const view = mvpPaginate(mvpSortRows(rows, sortState, req), parseInt(req.query.page, 10))
  view.sort = sortState.sort
  view.dir = sortState.dir
  return view
}

// Completed cases (Agreement accepted / Rejected / Withdrawn) are shown only on
// the Completed tab — they are excluded from My and the context tab.
function mvpActive (cases) {
  return cases.filter(function (c) { return MVP_COMPLETED.indexOf(c.status) === -1 })
}

// caseworker name -> team id (e.g. "M Walker" -> "A"), from grassmvp-teams.js.
function mvpTeamByCaseworker () {
  const map = {}
  require(grassmvpTeamsPath).teams.forEach(function (t) {
    t.caseworkers.forEach(function (cw) { map[cw] = t.id })
  })
  return map
}
// Reassignment overrides — picking a caseworker on the assign screen stores
// id -> assignee in the session; applied on load so a reassignment carries
// through every tab without mutating the data file. Assigning a case to a
// person also moves it into that person's team context (every case has a team).
function mvpApplyAssign (cases, req) {
  const map = (req.session.data && req.session.data.mvpAssign) || {}
  const teamOf = mvpTeamByCaseworker()
  return cases.map(function (c) {
    if (!map[c.id]) return c
    const assignee = map[c.id]
    return Object.assign({}, c, { assignee: assignee, team: teamOf[assignee] || c.team })
  })
}
// The caselist Select checkboxes submit selectCaseMVP; normalise to an array
// (one ticked box arrives as a string, several as an array).
function mvpSelectedIds (req) {
  const v = req.query.selectCaseMVP
  if (v === undefined || v === null || v === '') return []
  return Array.isArray(v) ? v : [v]
}

// ----- Filters (Assignee / Status / search) -----
// The "Find an application" panel checkbox values map to the data's assignee
// names and status strings. Selections persist in the session so they carry
// across tabs (like the context selector).
const MVP_ASSIGNEE_BY_VAL = {
  walker: 'M Walker', rsingh: 'R Singh', tokafor: 'T Okafor',
  carter: 'E Carter', jjones: 'J Jones', pshah: 'P Shah',
  ajones: 'A Jones', lowusu: 'L Owusu', kreed: 'K Reed',
  unassigned: 'Not assigned'
}
const MVP_STATUS_BY_VAL = {
  'application-received': 'Application received', 'in-review': 'In review',
  'on-hold': 'On hold', 'agreement-drafted': 'Agreement drafted',
  'agreement-offered': 'Agreement offered', 'agreement-accepted': 'Agreement accepted',
  rejected: 'Rejected', withdrawn: 'Withdrawn'
}
const MVP_VAL_BY_ASSIGNEE = {}
Object.keys(MVP_ASSIGNEE_BY_VAL).forEach(function (v) { MVP_VAL_BY_ASSIGNEE[MVP_ASSIGNEE_BY_VAL[v]] = v })
const MVP_VAL_BY_STATUS = {}
Object.keys(MVP_STATUS_BY_VAL).forEach(function (v) { MVP_VAL_BY_STATUS[MVP_STATUS_BY_VAL[v]] = v })

// Normalise a checkbox field to an array of real values (the kit appends a
// "_unchecked" sentinel; a single tick arrives as a string).
function mvpArr (v) {
  if (v === undefined || v === null || v === '') return []
  return (Array.isArray(v) ? v : [v]).filter(function (x) { return x && x !== '_unchecked' })
}
// Effective status for a row — the live case (Golden Grange) renders its status
// from the session, defaulting to "Application received".
function mvpEffStatus (c, req) {
  if (c.status === 'live') return req.session.data.caseStageMVP ? req.session.data.caseStatusMVP : 'Application received'
  return c.status
}
// Apply the active Assignee / Status / search filters. An empty facet imposes
// no constraint (every box ticked === all shown).
function mvpFilter (rows, req) {
  const d = req.session.data || {}
  const aNames = mvpArr(d.filterAssigneeMVP).map(function (v) { return MVP_ASSIGNEE_BY_VAL[v] }).filter(Boolean)
  const sNames = mvpArr(d.filterStatusMVP).map(function (v) { return MVP_STATUS_BY_VAL[v] }).filter(Boolean)
  const search = (d.searchMVP || '').toString().trim().toLowerCase()
  return rows.filter(function (c) {
    if (aNames.length && aNames.indexOf(c.assignee) === -1) return false
    if (sNames.length && sNames.indexOf(mvpEffStatus(c, req)) === -1) return false
    if (search) {
      // Search is SBI-only for now.
      if (String(c.sbi).toLowerCase().indexOf(search) === -1) return false
    }
    return true
  })
}

// Assignee options for the filter, scoped to the context. For a single team:
// that team's caseworkers (+ "Not assigned"). For All teams: `team` is null and
// the filter uses the autocomplete over `all` (every caseworker + "Not assigned").
function mvpAssigneeContext (ctx) {
  const teams = require(grassmvpTeamsPath).teams
  const optFor = function (name) { return { v: MVP_VAL_BY_ASSIGNEE[name] || 'unassigned', n: name } }
  const all = []
  teams.forEach(function (t) { t.caseworkers.forEach(function (n) { all.push(optFor(n)) }) })
  all.push({ v: 'unassigned', n: 'Not assigned' })
  let team = null
  if (ctx !== 'all') {
    const t = teams.find(function (x) { return x.id === ctx })
    team = (t ? t.caseworkers.map(optFor) : [])
    team.push({ v: 'unassigned', n: 'Not assigned' })
  }
  return { team: team, all: all }
}
// Per-facet counts for the current tab/context base (pre-facet), plus the active
// selections + search, handed to the template so the panel reflects reality.
function mvpFilterState (baseRows, req) {
  const d = req.session.data || {}
  const assignee = {}; const status = {}
  Object.keys(MVP_ASSIGNEE_BY_VAL).forEach(function (v) { assignee[v] = 0 })
  Object.keys(MVP_STATUS_BY_VAL).forEach(function (v) { status[v] = 0 })
  baseRows.forEach(function (c) {
    const av = MVP_VAL_BY_ASSIGNEE[c.assignee]; if (av) assignee[av]++
    const sv = MVP_VAL_BY_STATUS[mvpEffStatus(c, req)]; if (sv) status[sv]++
  })
  return {
    assignee: mvpArr(d.filterAssigneeMVP),
    status: mvpArr(d.filterStatusMVP),
    search: (d.searchMVP || '').toString(),
    counts: { assignee: assignee, status: status }
  }
}
// "Clear filters" link — wipe the filter keys and reload the bare path.
function mvpClearedFilters (req, res) {
  if (!req.query.clearMVPFilters) return false
  delete req.session.data.filterAssigneeMVP
  delete req.session.data.filterStatusMVP
  delete req.session.data.filterStageMVP
  delete req.session.data.searchMVP
  res.redirect(req.path)
  return true
}

// ----- grants-dashboard-mvp only: Stage facet (derived from status) -----
// "Stage" is a coarse grouping over the case status, shown/sorted/filtered on the
// MVP GTIF caselist only. Kept out of the shared mvpFilter/mvpFilterState so
// it can never leak into the original grants-dashboard / GrassMVP caselists.
const MVP_STAGE_OPTS = [
  { v: 'application', n: 'Application' },
  { v: 'agreement', n: 'Agreement' },
  { v: 'payments', n: 'Payments' }
]
const MVP_STAGE_NAMES = { application: 'Application', agreement: 'Agreement', payments: 'Payments' }
const MVP_STAGE_RANK = { Application: 1, Agreement: 2, Payments: 3 }
// Map a case's (effective) status to its stage name. Rejected / Withdrawn are
// terminal outcomes with no pipeline stage -> '' (rendered as "—").
function mvpStageName (c, req) {
  const eff = mvpEffStatus(c, req)
  if (eff === 'Agreement accepted') return 'Payments'
  if (eff === 'Agreement drafted' || eff === 'Agreement offered') return 'Agreement'
  if (eff === 'Application received' || eff === 'In review' || eff === 'On hold') return 'Application'
  return ''
}
// Attach the derived `stage` to every row so display, sort and filter all agree.
// Applied to the base set (before filtering) by every caselist route that shows
// the Stage column.
function mvpWithStage (rows, req) {
  return rows.map(function (c) { return Object.assign({}, c, { stage: mvpStageName(c, req) }) })
}
// Sort rank from the stage already attached to the row (pipeline order; blank last).
function mvpStageRank (c) {
  return MVP_STAGE_RANK[c.stage] || 4
}
// Apply the Stage filter (session filterStageMVP) on top of the shared filters.
function mvpStageFilter (rows, req) {
  const sel = mvpArr((req.session.data || {}).filterStageMVP)
  if (!sel.length) return rows
  const names = sel.map(function (v) { return MVP_STAGE_NAMES[v] }).filter(Boolean)
  return rows.filter(function (c) { return names.indexOf(c.stage) !== -1 })
}
// Selected Stage values, for the filter UI + removable tags.
function mvpStageState (req) {
  return { stage: mvpArr((req.session.data || {}).filterStageMVP) }
}

// The "My cases" tab can be pointed at any caseworker who has cases. The chosen
// person (default M Walker) drives both the tab label ("<name>'s cases") and the
// filter. The autocomplete range is every user that currently owns at least one
// case (mvpUsersWithCases).
function mvpAllCaseworkers () {
  let names = []
  require(grassmvpTeamsPath).teams.forEach(function (t) { names = names.concat(t.caseworkers) })
  return names
}
function mvpMyAssignee (req) {
  const valid = mvpAllCaseworkers()
  if (req.query.myAssignee && valid.indexOf(req.query.myAssignee) !== -1) req.session.data.mvpMyAssignee = req.query.myAssignee
  const stored = req.session.data && req.session.data.mvpMyAssignee
  return valid.indexOf(stored) !== -1 ? stored : 'M Walker'
}
function mvpUsersWithCases (req) {
  const owners = {}
  mvpApplyAssign(loadMVPCases(), req).forEach(function (c) {
    if (c.assignee && c.assignee !== 'Not assigned') owners[c.assignee] = true
  })
  return Object.keys(owners).sort()
}

// Budgeting information on the GrassMVP caselist is a persistent, per-session
// disclosure that is INDEPENDENT of the caselist filters. ?budget=show / =hide
// flips a session flag (showBudgetMVP); once shown it stays shown until hidden,
// surviving every filter, search, sort, page and tab change on its own — and
// filtering, searching or sorting never touches it.
//
// It used to ride in the query string (?budget=yes, re-serialized from req.query
// on every toggle). That coupled it to the filters two ways: applying a filter
// dropped budget=yes (so the panel closed), and — worse — rebuilding the href via
// URLSearchParams(req.query) comma-joined the multi-value filter params
// (filterStatusMVP=_unchecked,on-hold) into one bad token, which then poisoned
// the session filter and reset the list to all cases. A session flag removes the
// coupling entirely. Only sort/dir/page (query-based caselist state) are carried
// on the toggle link; filters/search live in the session and persist on their own,
// so they are deliberately NOT reserialized here.
function mvpBudgetToggle (req) {
  const d = req.session.data || (req.session.data = {})
  if (req.query.budget === 'show') d.showBudgetMVP = true
  else if (req.query.budget === 'hide') d.showBudgetMVP = false
  const showBudget = !!d.showBudgetMVP
  const keep = new URLSearchParams()
  ;['sort', 'dir', 'page'].forEach(function (k) {
    const v = req.query[k]
    if (v != null && v !== '') keep.set(k, v)
  })
  keep.set('budget', showBudget ? 'hide' : 'show')
  return {
    showBudget: showBudget,
    budgetToggleHref: req.path + '?' + keep.toString()
  }
}

// My cases — a chosen caseworker's active cases. Tab-scoped controls only
// (Change assignee); the status/search filter lives on the All cases tab.
router.get('/GrassMVP/caselist', function (req, res) {
  if (mvpClearedFilters(req, res)) return
  const ctx = mvpCtx(req)
  const myAssignee = mvpMyAssignee(req)
  const base = mvpWithStage(mvpApplyAssign(loadMVPCases(), req), req)
  const rows = mvpActive(base.filter(function (c) { return c.assignee === myAssignee }))
  res.render('GrassMVP/caselist', Object.assign({
    ctx: ctx, myAssignee: myAssignee, usersWithCases: mvpUsersWithCases(req), view: mvpBuildView(rows, req)
  }, mvpBudgetToggle(req)))
})

// ----- Caselist: all (completed) -----
// (The Team tab was removed from GrassMVP — My cases + All cases only.)
// All cases — EVERY case (all teams, all statuses, including closed/unassigned).
// This tab carries the permanent SBI search + the Status filter.
router.get('/GrassMVP/caselist-completed', function (req, res) {
  if (mvpClearedFilters(req, res)) return
  const ctx = mvpCtx(req)
  const base = mvpWithStage(mvpApplyAssign(loadMVPCases(), req), req)
  const rows = mvpStageFilter(mvpFilter(base, req), req)
  res.render('GrassMVP/caselist-completed', Object.assign({
    ctx: ctx, mvpFilters: mvpFilterState(base, req), stageFilters: mvpStageState(req), myAssignee: mvpMyAssignee(req), view: mvpBuildView(rows, req)
  }, mvpBudgetToggle(req)))
})

// ----- Assign screens -----
// Assign screen — shows the ticked case(s) and a caseworker picker. The picker
// is every caseworker across all teams (autocomplete-enhanced in the template).
router.get('/GrassMVP/caselist-assign', function (req, res) {
  const ctx = mvpCtx(req)
  const ids = mvpSelectedIds(req)
  const picked = mvpApplyAssign(loadMVPCases(), req).filter(function (c) { return ids.indexOf(c.id) !== -1 })
  // Reassign if ANY picked case already has a caseworker; otherwise Assign.
  const anyAssigned = picked.some(function (c) { return c.assignee && c.assignee !== 'Not assigned' })
  // Give each row the id list MINUS itself, so the "Remove" link can reload the
  // page with that case dropped from the selection.
  const selected = picked.map(function (c) {
    return Object.assign({}, c, {
      removeIds: picked.filter(function (o) { return o.id !== c.id }).map(function (o) { return o.id })
    })
  })
  let caseworkers = []
  require(grassmvpTeamsPath).teams.forEach(function (t) { caseworkers = caseworkers.concat(t.caseworkers) })
  res.render('GrassMVP/caselist-assign', { ctx: ctx, selected: selected, caseworkers: caseworkers, anyAssigned: anyAssigned })
})

// Confirm — record the chosen caseworker against every selected case, then
// return to the All cases tab where the Assignee column reflects the change.
router.get('/GrassMVP/assign-confirm', function (req, res) {
  const ids = mvpSelectedIds(req)
  const assignee = req.query.mvpAssignee
  if (assignee && ids.length) {
    const map = req.session.data.mvpAssign || {}
    ids.forEach(function (id) { map[id] = assignee })
    req.session.data.mvpAssign = map
  }
  res.redirect('/GrassMVP/caselist-completed')
})

// ----- Case journey (cloned from caseReal) -----
makeStageRoute('/tasklistStageMVP', {
  stageCountKey:    'stageCountMVP',
  stageKey:         'caseStageMVP',
  statusKey:        'caseStatusMVP',
  tagKey:           'caseStatusTagMVP',
  firstRedirect:    '/GrassMVP/caselist',
  tasklistRedirect: '/GrassMVP/caseMVP/tasklist-stage',
});

// ============================================================
// GrassMVP/caseMVP routes (Golden Grange journey — cloned from caseReal)
// ============================================================

// --- Approval/rejection ---

makeApproveRoute('/app-approve2MVP', {
  decisionKey:           'decision1MVP',
  approvedKey:           'caseApprovedMVP',
  agreementStageKey:     'agreementStageMVP',
  reviewNoteKey:         'reviewNoteMVP',
  filteredReviewNoteKey: 'filteredReviewNoteMVP',
  stageKey:              'caseStageMVP',
  statusKey:             'caseStatusMVP',
  tagKey:                'caseStatusTagMVP',
  onApproveRedirect:     '/tasklistStageMVP',
  amendRedirect:         '/GrassMVP/caseMVP/amend-confirm',
  returnRedirect:        '/GrassMVP/caseMVP/return-confirm',
  defaultRedirect:       '/GrassMVP/caseMVP/tasklist-stage',
});

// --- State resets ---

router.get('/resume2MVP', function (req, res) {
  // Returns MVP case (Golden Grange) to 'In review' after a pause or rejection reopen
  req.session.data.caseStageMVP     = 'review';
  req.session.data.caseStatusMVP    = 'In review';
  req.session.data.caseStatusTagMVP = 'govuk-tag govuk-tag--blue';
  res.redirect('/GrassMVP/caseMVP/tasklist-stage');
});

router.get('/amendReturn1MVP', function (req, res) {
  // Cancels amend/return flow and restores MVP case (Golden Grange) to 'In review'
  req.session.data.caseStageMVP     = 'review';
  req.session.data.caseStatusMVP    = 'In review';
  req.session.data.caseStatusTagMVP = 'govuk-tag govuk-tag--blue';
  res.redirect('/GrassMVP/caseMVP/tasklist-stage');
});

// --- Confirmation gates ---

router.get('/returnConf1MVP', function (req, res) {
  // Proceeds with return if confirmed, otherwise cancels back to tasklist
  if (req.session.data.rConfMVP === 'yes') {
    res.redirect('/GrassMVP/caseMVP/tasklist-stage');
  } else {
    res.redirect('/amendReturn1MVP');
  }
});

router.get('/terminateConf1MVP', function (req, res) {
  // Finalises termination if confirmed, otherwise leaves MVP case (Golden Grange) stage unchanged
  if (req.session.data.tConfMVP === 'yes') {
    req.session.data.caseStageMVP     = 'terminate';
    req.session.data.caseStatusMVP    = 'Terminated';
    req.session.data.caseStatusTagMVP = 'govuk-tag govuk-tag--red';
  }
  res.redirect('/GrassMVP/caseMVP/tasklist-stage');
});

router.get('/amendConf1MVP', function (req, res) {
  // Proceeds with amendment if confirmed, otherwise cancels back to tasklist
  if (req.session.data.aConfMVP === 'yes') {
    res.redirect('/GrassMVP/caseMVP/tasklist-stage');
  } else {
    res.redirect('/amendReturn1MVP');
  }
});

// --- Amendment flow ---

makeAmendRoute('/amend1MVP', {
  decisionKey: 'decisionAmMVP',
  stageKey:    'caseStageMVP',
  statusKey:   'caseStatusMVP',
  tagKey:      'caseStatusTagMVP',
  redirectTo:  '/GrassMVP/caseMVP/tasklist-stage',
});

router.get('/amend2MVP', function (req, res) {
  // Closes MVP case (Golden Grange) via amendment submission
  req.session.data.caseStageMVP     = 'amendment_submitted';
  req.session.data.caseStatusMVP    = 'Case close by amendment';
  req.session.data.caseStatusTagMVP = 'govuk-tag govuk-tag--orange';
  res.redirect('/GrassMVP/caseMVP/tasklist-stage');
});

// --- Agreement sent ---

makeAgreementSentRoute('/aggSent2MVP', {
  decisionKey:     'decisionAgMVP',
  rawNoteKey:      'agreeNoteMVP',
  filteredNoteKey: 'filteredAggNoteMVP',
  stageKey:        'caseStageMVP',
  statusKey:       'caseStatusMVP',
  tagKey:          'caseStatusTagMVP',
  onSentRedirect:  '/tasklistStageMVP',
  defaultRedirect: '/GrassMVP/caseMVP/tasklist-stage',
});

// --- Termination flow ---

router.get('/terminate1MVP', function (req, res) {
  // Begins termination process for MVP case (Golden Grange)
  req.session.data.caseStageMVP     = 'pending-termination';
  req.session.data.caseStatusMVP    = 'Preparing to terminate';
  req.session.data.caseStatusTagMVP = 'govuk-tag govuk-tag--orange';
  res.redirect('/GrassMVP/caseMVP/tasklist-stage');
});

router.get('/terminatePrepMVP', function (req, res) {
  // Routes termination preparation outcome: confirm page, end process, or default
  const d = req.session.data;
  switch (d.decisionTrMVP) {
  case 'Terminate agreement':
    d.filteredTrNoteMVP = stripEmptyAndNulls(d.terminateNoteMVP);
    return res.redirect('/GrassMVP/caseMVP/terminate-confirm');
  case 'End termination process':
    d.caseStageMVP     = 'pay';
    d.caseStatusMVP    = 'Agreement accepted';
    d.caseStatusTagMVP = 'govuk-tag govuk-tag--green';
    return res.redirect('/GrassMVP/caseMVP/tasklist-stage');
  }
  res.redirect('/GrassMVP/caseMVP/tasklist-stage');
});

// --- Termination task routes ---

const D2MVPT = '/GrassMVP/caseMVP/tasklist-stage';

// Note: original task1TrT2MVP default branch used wrong keys (terminateTagMVP/terminateStatusMVP). Fixed to terminate1TagMVP/terminate1StatusMVP.
makeTaskRoute('/task1TrT2MVP', {
  checkedKey:        'terminateCheckedMVP',
  decisionKey:       'decisionTerminateTask1MVP',
  noteActionKey:     'noteActionTerminateTask1MVP',
  tagKey:            'terminate1TagMVP',
  statusKey:         'terminate1StatusMVP',
  rawNoteKey:        'task1TrNoteMVP',
  filteredNoteKey:   'filteredNote1TrMVP',
  rawNoteKey2:       'task1TrNote2MVP',
  filteredNoteKey2:  'filteredNote1Tr_2MVP',
  outcomes:          TERMINATE_OUTCOMES,
  redirectTo:        D2MVPT,
});

makeTaskRoute('/task2TrT2MVP', {
  decisionKey:       'decisionTerminateTask2MVP',
  noteActionKey:     'noteActionTerminateTask2MVP',
  tagKey:            'terminate2TagMVP',
  statusKey:         'terminate2StatusMVP',
  rawNoteKey:        'task2TrNoteMVP',
  filteredNoteKey:   'filteredNote2TrMVP',
  rawNoteKey2:       'task2TrNote2MVP',
  filteredNoteKey2:  'filteredNote2Tr_2MVP',
  outcomes:          TERMINATE_OUTCOMES,
  redirectTo:        D2MVPT,
});

// --- Task review routes ---

makeTaskRoute('/task1T2MVP', {
  checkedKey:        'detailsCheckedMVP',
  decisionKey:       'decisionTask1MVP',
  noteActionKey:     'noteActionTask1MVP',
  tagKey:            'detailsTagMVP',
  statusKey:         'detailsStatusMVP',
  rawNoteKey:        'task1NoteMVP',
  filteredNoteKey:   'filteredNote1MVP',
  rawNoteKey2:       'task1Note2MVP',
  filteredNoteKey2:  'filteredNote1_2MVP',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2MVPT,
});

makeTaskRoute('/task2T2MVP', {
  checkedKey:        'detailsCheckedMVP',
  decisionKey:       'decisionTask2MVP',
  noteActionKey:     'noteActionTask2MVP',
  tagKey:            'calcsTagMVP',
  statusKey:         'calcsStatusMVP',
  rawNoteKey:        'task2NoteMVP',
  filteredNoteKey:   'filteredNote2MVP',
  rawNoteKey2:       'task2Note2MVP',
  filteredNoteKey2:  'filteredNote2_2MVP',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2MVPT,
});

makeTaskRoute('/task3T2MVP', {
  checkedKey:        'detailsCheckedMVP',
  decisionKey:       'decisionTask3MVP',
  noteActionKey:     'noteActionTask3MVP',
  tagKey:            'sssiTagMVP',
  statusKey:         'sssiStatusMVP',
  rawNoteKey:        'task3NoteMVP',
  filteredNoteKey:   'filteredNote3MVP',
  rawNoteKey2:       'task3Note2MVP',
  filteredNoteKey2:  'filteredNote3_2MVP',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2MVPT,
});

// Additional review tasks b and d (ditch, ponds). Same review outcome + notes +
// status pattern as task 1–3.
makeTaskRoute('/taskBT2MVP', {
  checkedKey:        'detailsCheckedMVP',
  decisionKey:       'decisionTaskBMVP',
  noteActionKey:     'noteActionTaskBMVP',
  tagKey:            'taskBTagMVP',
  statusKey:         'taskBStatusMVP',
  rawNoteKey:        'taskBNoteMVP',
  filteredNoteKey:   'filteredNoteBMVP',
  rawNoteKey2:       'taskBNote2MVP',
  filteredNoteKey2:  'filteredNoteB_2MVP',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2MVPT,
});

makeTaskRoute('/taskDT2MVP', {
  checkedKey:        'detailsCheckedMVP',
  decisionKey:       'decisionTaskDMVP',
  noteActionKey:     'noteActionTaskDMVP',
  tagKey:            'taskDTagMVP',
  statusKey:         'taskDStatusMVP',
  rawNoteKey:        'taskDNoteMVP',
  filteredNoteKey:   'filteredNoteDMVP',
  rawNoteKey2:       'taskDNote2MVP',
  filteredNoteKey2:  'filteredNoteD_2MVP',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2MVPT,
});

// Ponds task variant A (task-d_a, medium case): "Save and return" posts only the
// per-parcel answers (pondsMeetMVP_<id> / pondsReasonMVP_<id>), which the kit
// has already stored in session data. A parcel answered Yes drops any reason
// left over from an earlier No.
router.all('/pondsSaveMVP', function (req, res) {
  const d = req.session.data;
  Object.keys(d).forEach(function (k) {
    if (k.indexOf('pondsMeetMVP_') === 0 && d[k] === 'Yes') {
      delete d['pondsReasonMVP_' + k.slice('pondsMeetMVP_'.length)];
    }
  });
  res.redirect(D2MVPT);
});

// Task E — buildings manual check (HEF1). Listed before the ponds task (D).
makeTaskRoute('/taskET2MVP', {
  checkedKey:        'detailsCheckedMVP',
  decisionKey:       'decisionTaskEMVP',
  noteActionKey:     'noteActionTaskEMVP',
  tagKey:            'taskETagMVP',
  statusKey:         'taskEStatusMVP',
  rawNoteKey:        'taskENoteMVP',
  filteredNoteKey:   'filteredNoteEMVP',
  rawNoteKey2:       'taskENote2MVP',
  filteredNoteKey2:  'filteredNoteE_2MVP',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2MVPT,
});

makeTaskRoute('/task5T2MVP', {
  checkedKey:        'detailsCheckedMVP',
  decisionKey:       'decisionTask5MVP',
  noteActionKey:     'noteActionTask5MVP',
  tagKey:            'paymentTagMVP',
  statusKey:         'paymentStatusMVP',
  rawNoteKey:        'task5NoteMVP',
  filteredNoteKey:   'filteredNote5MVP',
  rawNoteKey2:       'task5Note2MVP',
  filteredNoteKey2:  'filteredNote5_2MVP',
  outcomes:          REVIEW_OUTCOMES,
  redirectTo:        D2MVPT,
});

// --- Case assignment ---

router.get('/caselistTeam2MVP', function (req, res) {
  // Marks MVP case (Golden Grange) as assigned and returns to caselist
  req.session.data.caseAssignedMVP = 'yes';
  res.redirect('/GrassMVP/caselist');
});

// --- Amendment task routes ---

makeTaskRoute('/task1T2AmMVP', {
  decisionKey:       'decisionTaskAm1MVP',
  noteActionKey:     'noteActionTaskAm1MVP',
  tagKey:            'amend1TagMVP',
  statusKey:         'amend1StatusMVP',
  rawNoteKey:        'task1AmNoteMVP',
  filteredNoteKey:   'filteredNoteAm1MVP',
  rawNoteKey2:       'task1_2AmNoteMVP',
  filteredNoteKey2:  'filteredNoteAm1_2MVP',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2MVPT,
});

makeTaskRoute('/task2T2AmMVP', {
  decisionKey:       'decisionTaskAm2MVP',
  noteActionKey:     'noteActionTaskAm2MVP',
  tagKey:            'amend2TagMVP',
  statusKey:         'amend2StatusMVP',
  rawNoteKey:        'task2AmNoteMVP',
  filteredNoteKey:   'filteredNoteAm2MVP',
  rawNoteKey2:       'task2_2AmNoteMVP',
  filteredNoteKey2:  'filteredNoteAm2_2MVP',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2MVPT,
});

makeTaskRoute('/task3T2AmMVP', {
  decisionKey:       'decisionTaskAm3MVP',
  noteActionKey:     'noteActionTaskAm3MVP',
  tagKey:            'amend3TagMVP',
  statusKey:         'amend3StatusMVP',
  rawNoteKey:        'task3AmNoteMVP',
  filteredNoteKey:   'filteredNoteAm3MVP',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2MVPT,
});

makeTaskRoute('/task4T2AmMVP', {
  decisionKey:       'decisionTaskAm4MVP',
  noteActionKey:     'noteActionTaskAm4MVP',
  tagKey:            'amend4TagMVP',
  statusKey:         'amend4StatusMVP',
  rawNoteKey:        'task4NoteMVP',
  filteredNoteKey:   'filteredNoteAm4MVP',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2MVPT,
});

// --- Agreement progression ---

router.get('/agreementStage2MVP', function (req, res) {
  // Unlocks the agreement tab in the MVP case (Golden Grange) navigation
  req.session.data.agreementStageMVP = 'yes';
  res.redirect('/GrassMVP/caselist');
});

// --- Agreement task routes ---

makeTaskRoute('/task1AgT2MVP', {
  checkedKey:        'AgreeCheckedMVP',
  decisionKey:       'decisionAgreeTask1MVP',
  noteActionKey:     'noteActionAgreeTask1MVP',
  tagKey:            'agreeTagMVP',
  statusKey:         'agreeStatusMVP',
  rawNoteKey:        'task1ANoteMVP',
  filteredNoteKey:   'filteredNote1AMVP',
  rawNoteKey2:       'task1ANote2MVP',
  filteredNoteKey2:  'filteredNote1A_2MVP',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2MVPT,
});

makeTaskRoute('/task2AgT2MVP', {
  decisionKey:       'decisionAgreeTask2MVP',
  noteActionKey:     'noteActionAgreeTask2MVP',
  tagKey:            'agreeSTagMVP',
  statusKey:         'agreeSStatusMVP',
  rawNoteKey:        'task2ANoteMVP',
  filteredNoteKey:   'filteredNoteA2MVP',
  rawNoteKey2:       'task2ANote2MVP',
  filteredNoteKey2:  'filteredNote2A_2MVP',
  outcomes:          AGREEMENT_OUTCOMES,
  redirectTo:        D2MVPT,
});

// --- Agreement signing ---

router.get('/setAgreeSign2MVP', function (req, res) {
  // Records customer signature and advances MVP case (Golden Grange) status
  req.session.data.caseStatusMVP = 'Agreement accepted';
  res.redirect('/tasklistStageMVP');
});

// --- Stage progression ---

router.get('/startMVP', function (req, res) {
  // Resets MVP case (Golden Grange) to the start stage (used when re-entering a completed case)
  req.session.data.caseStageMVP     = 'start';
  req.session.data.caseStatusMVP    = 'Application received';
  req.session.data.caseStatusTagMVP = 'govuk-tag govuk-tag--grey';
  req.session.data.stageCountMVP    = 1;
  res.redirect('/GrassMVP/caselist');
});


// MVP case (Golden Grange) — same lifecycle pattern as MVP case (Golden Grange) so the first hit
// after clearing data lands on the caselist (with the case row showing 'Application
// received') and subsequent hits walk the case through its stages.
makeStageRoute('/tasklistStageMVP', {
  stageCountKey:    'stageCountMVP',
  stageKey:         'caseStageMVP',
  statusKey:        'caseStatusMVP',
  tagKey:           'caseStatusTagMVP',
  firstRedirect:    '/GrassMVP/caselist',
  tasklistRedirect: '/GrassMVP/caseMVP/tasklist-stage',
});

// --- 5-month checks ---

router.get('/6month1MVP', function (req, res) {
  // Transitions MVP case (Golden Grange) into the simple single-task 6-month phase
  req.session.data.caseStatusMVP = '6 month checks';
  req.session.data.caseStageMVP  = '6month';
  res.redirect('/GrassMVP/caseMVP/tasklist-stage');
});

router.get('/month5_1MVP', function (req, res) {
  // 6-month-check completion step within the MVP case. The base /month5_1
  // it was cloned from has no handler; this keeps the action inside GrassMVP
  // (form fields are now MVP-scoped) and returns to the case tasklist.
  res.redirect('/GrassMVP/caseMVP/tasklist-stage');
});

router.get('/6month1FullMVP', function (req, res) {
  // Transitions MVP case (Golden Grange) into the FULL 6-month phase
  // (5 tasks: AAC re-run, AAC review, management control, Siti Tenure, LPIS)
  // Per draft content for FGP-1109.
  req.session.data.caseStatusMVP = '6 month checks (full)';
  req.session.data.caseStageMVP  = '6month-full';
  res.redirect('/GrassMVP/caseMVP/tasklist-stage');
});

makeTaskRoute('/task6m1MVP', {
  decisionKey:       'decisionTask1mMVP',
  noteActionKey:     'noteActionTask1mMVP',
  tagKey:            'month5_1TagMVP',
  statusKey:         'month5_1StatusMVP',
  rawNoteKey:        'task1mNoteMVP',
  filteredNoteKey:   'filteredNote1mMVP',
  rawNoteKey2:       'task1mNote2MVP',
  filteredNoteKey2:  'filteredNote1m_2MVP',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2MVPT,
});

makeTaskRoute('/task5m2MVP', {
  decisionKey:       'decisionTask2mMVP',
  noteActionKey:     'noteActionTask2mMVP',
  tagKey:            'month5_2TagMVP',
  statusKey:         'month5_2StatusMVP',
  rawNoteKey:        'task2mNoteMVP',
  filteredNoteKey:   'filteredNote2mMVP',
  rawNoteKey2:       'task2mNote2MVP',
  filteredNoteKey2:  'filteredNote2m_2MVP',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2MVPT,
});

makeTaskRoute('/task5m3MVP', {
  decisionKey:       'decisionTask3mMVP',
  noteActionKey:     'noteActionTask3mMVP',
  tagKey:            'month5_3TagMVP',
  statusKey:         'month5_3StatusMVP',
  rawNoteKey:        'task3mNoteMVP',
  filteredNoteKey:   'filteredNote3mMVP',
  rawNoteKey2:       'task3mNote2MVP',
  filteredNoteKey2:  'filteredNote3m_2MVP',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2MVPT,
});

makeTaskRoute('/task5m4MVP', {
  decisionKey:       'decisionTask4mMVP',
  noteActionKey:     'noteActionTask4mMVP',
  tagKey:            'month5_4TagMVP',
  statusKey:         'month5_4StatusMVP',
  rawNoteKey:        'task4mNoteMVP',
  filteredNoteKey:   'filteredNote4mMVP',
  rawNoteKey2:       'task4mNote2MVP',
  filteredNoteKey2:  'filteredNote4m_2MVP',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2MVPT,
});

makeTaskRoute('/task5m5MVP', {
  decisionKey:       'decisionTask5mMVP',
  noteActionKey:     'noteActionTask5mMVP',
  tagKey:            'month5_5TagMVP',
  statusKey:         'month5_5StatusMVP',
  rawNoteKey:        'task5mNoteMVP',
  filteredNoteKey:   'filteredNote5mMVP',
  rawNoteKey2:       'task5mNote2MVP',
  filteredNoteKey2:  'filteredNote5m_2MVP',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2MVPT,
});

makeTaskRoute('/task5m6MVP', {
  decisionKey:       'decisionTask6mMVP',
  noteActionKey:     'noteActionTask6mMVP',
  tagKey:            'month5_6TagMVP',
  statusKey:         'month5_6StatusMVP',
  rawNoteKey:        'task6mNoteMVP',
  filteredNoteKey:   'filteredNote6mMVP',
  rawNoteKey2:       'task6mNote2MVP',
  filteredNoteKey2:  'filteredNote6m_2MVP',
  outcomes:          MONTH5_OUTCOMES,
  redirectTo:        D2MVPT,
});

// --- Utility routes ---


router.get('/endTerminateMVP', function (req, res) {
  // Ends termination process and restores MVP case (Golden Grange) to 'Agreement accepted' if confirmed
  if (req.session.data.terminateDecisionMVP === 'yes') {
    req.session.data.caseStageMVP     = 'pay';
    req.session.data.caseStatusMVP    = 'Agreement accepted';
    req.session.data.caseStatusTagMVP = 'govuk-tag govuk-tag--green';
  }
  res.redirect('/GrassMVP/caseMVP/tasklist-stage');
});

// ----- PA3 v8 caseworking journey (copied from the Woodlands prototype) -----
// Sign-in -> caselist -> FC review -> record area (launches the v2 case admin in a
// new tab) -> tell customer. Views in views/pa3/v8, routes in routes/pa3/v8.
require('./routes/pa3/v8/casework.js')(router)

// ----- Applicant portal prototype (landing page by phase + mini journeys) -----
require('./routes/applicant-portal/index.js')(router)

// ===== Water management Cleaning 1.1 (copy of the 1.0 reference with a repeatable customer contact and Check again on issues; own routes, views, data and session keys) =====
// ============================================================
// Water management — caselist (200 cases, no paging, no assignment, three tabs).
// Search on Case ID or SBI. Cases are ranked by score (highest first, earliest
// application wins a tie); Cumulative value is the running total of Grant value down
// that ranking, so it stays fixed to each case when the table is re-sorted or
// searched. Data: data/water-management-cases.js.
// ============================================================
const waterC11CasesPath = path.join(__dirname, 'data', 'water-management-c11-cases.js')
// Three tabs over the same 200 cases (?tab=):
//   dedupe  (default) - applications on an SBI that has more than one case, grouped by
//                       SBI, no cumulative value; these open as cases (duplicate check)
//   ranking           - ranked by score with Cumulative value, the budget line and the
//                       Progress list button
//   all               - full case list, Grasslands columns (no assignment, so no Select
//                       or Assignee): ID, Business, SBI, Submitted, Value (£K), Stage, Status
// Statuses: Application received; the five decisions a caseworker can make (Withdrawn, Withdrawn as
// duplicate, Rejected, Rejected as duplicate, Returned to customer); Withdrawn can also come from the data
// file; Progressed (session, only via the bulk Progress list: it is no longer a case decision).
// The budgeting panel above the tabs is client-side (see the template).
const WATERC11_TABS = ['dedupe', 'ranking', 'all']
const WATERC11_SORT_KEYS = {
  dedupe: ['id', 'sbi', 'score', 'value', 'date', 'status'],
  ranking: ['id', 'sbi', 'score', 'value', 'cumulative', 'date'],
  all: ['id', 'business', 'sbi', 'date', 'value', 'stage', 'status']
}
const WATERC11_STATUS_TAG = { 'Application received': 'grey', 'Progressed': 'green', 'Withdrawn': 'orange', 'Withdrawn as duplicate': 'orange', 'Rejected': 'red', 'Rejected as duplicate': 'red', 'Returned to customer': 'blue' }
// Ranking order: Application received first (the only ones that count towards the cumulative value
// and can be promoted), then the rest by status, each group by score. Scores are never changed by an outcome.
const WATERC11_STATUS_ORDER = ['Application received', 'Progressed', 'Returned to customer', 'Rejected as duplicate', 'Rejected', 'Withdrawn as duplicate', 'Withdrawn']
// Cap on the total grant value claimable by one SBI across all its applications.
const WATERC11_SBI_CAP = 300000
const WATERC11_DEFAULT_BUDGET = 5000000

// The application window. Open (the start): only the 45 applications marked early: true in the data file. Closed (the
// footer link): every application, including the late one. Case and issue states carry over from open to closed; the
// one exception is in waterC11CloseWindow. res.locals.waterC11Scenario ('early' / 'current') tells the templates which
// data is showing (footer text and the saved modelling settings).
function waterC11WindowClosed (req) {
  return !!(req.session && req.session.data && req.session.data.waterC11Window === 'closed')
}
function waterC11ScenarioCases (req) {
  const cases = require(waterC11CasesPath).cases
  return waterC11WindowClosed(req) ? cases : cases.filter(function (c) { return c.early })
}
// Closing the window brings in new applications. A Completed issue that gets a new one changes to Check again,
// with the same assignee. Everything else (including the notes on the earlier cases) stays as it was.
function waterC11CloseWindow (req) {
  if (waterC11WindowClosed(req)) return
  const d = waterC11Session(req)
  const added = require(waterC11CasesPath).cases.filter(function (c) { return !c.early })
  added.forEach(function (c) {
    if (d.waterC11IssueState[c.sbi] === 'complete') d.waterC11IssueState[c.sbi] = 'recheck'
  })
  d.waterC11Window = 'closed'
}
router.use('/WaterManagementC11', function (req, res, next) {
  res.locals.waterC11Scenario = waterC11WindowClosed(req) ? 'current' : 'early'
  next()
})
// Case pages have a single Back link: to the list or SBI page the case was opened from, else All cases.
router.use('/WaterManagementC11/case', function (req, res, next) {
  const from = String(req.get('referer') || '').match(/\/WaterManagementC11\/(caselist|issue)(\?[^#]*)?$/)
  const d = (req.session && req.session.data) || {}
  if (from) d.waterC11CaseBack = from[0]
  res.locals.waterC11CaseBack = d.waterC11CaseBack || '/WaterManagementC11/caselist?tab=all'
  next()
})
router.get('/WaterManagementC11/window-closed', function (req, res) {
  waterC11CloseWindow(req)
  // Stay on the start page or a list tab.
  const from = String(req.get('referer') || '')
  const to = /\/WaterManagementC11\/start/.test(from) ? 'start' : 'caselist?tab=' + (/tab=all/.test(from) ? 'all' : (/tab=ranking/.test(from) ? 'ranking' : 'dedupe'))
  req.session.save(function () { res.redirect('/WaterManagementC11/' + to) })
})
function waterC11Maps (req) {
  const d = (req.session && req.session.data) || {}
  return { rejectedDup: d.waterC11Rejected || {}, rejected: d.waterC11Removed || {}, withdrawnDup: d.waterC11WithdrawnDup || {}, withdrawn: d.waterC11Withdrawn || {}, returned: d.waterC11Returned || {}, progressed: d.waterC11Progressed || {} }
}
function waterC11StatusOf (c, maps) {
  if (maps.rejectedDup[c.id]) return 'Rejected as duplicate'
  if (maps.rejected[c.id]) return 'Rejected'
  if (maps.returned[c.id]) return 'Returned to customer'
  if (maps.withdrawnDup[c.id]) return 'Withdrawn as duplicate'
  if (c.status === 'Withdrawn' || maps.withdrawn[c.id]) return 'Withdrawn'
  if (maps.progressed[c.id]) return 'Progressed'
  return 'Application received'
}
// Whether a ranked row belongs on Model the list: anything not withdrawn or rejected.
function waterC11InModel (r) {
  return !/^(Withdrawn|Rejected)/.test(r.status)
}
// Every case, ranked: live applications (not rejected, withdrawn or returned) first by score
// (highest first, earliest date breaks a tie), then the ones out of the running.
// Cumulative value only counts live applications. Also the score tiers the budget
// panel needs (a tier is funded only if every case at that score fits).
function waterC11Ranked (req) {
  delete require.cache[require.resolve(waterC11CasesPath)]
  delete require.cache[require.resolve(waterC11AnswersPath)]
  const answers = require(waterC11AnswersPath)
  const maps = waterC11Maps(req)
  // A late application (closedOnly) only exists once the application window has closed.
  const windowClosed = !!(req.session && req.session.data && req.session.data.waterC11Window === 'closed')
  const cases = waterC11ScenarioCases(req).filter(function (c) { return !c.closedOnly || windowClosed })
  const sbiCount = {}
  cases.forEach(function (c) { sbiCount[c.sbi] = (sbiCount[c.sbi] || 0) + 1 })
  // Capping: the applications for one SBI can only add up to the cap (cumulatively, best score
  // first, earliest date breaking a tie). Applications still in play or already progressed take
  // part, so a capped value stays put once the list is progressed. Value is kept; the capped
  // value is what ranking and cumulative value use.
  const capped = {}
  const used = {}
  cases.filter(function (c) { const s = waterC11StatusOf(c, maps); return s === 'Application received' || s === 'Progressed' })
    .sort(function (a, b) { return (b.score - a.score) || (grassDateVal(a.date) - grassDateVal(b.date)) || (a.id < b.id ? -1 : 1) })
    .forEach(function (c) {
      const room = Math.max(0, WATERC11_SBI_CAP - (used[c.sbi] || 0))
      capped[c.id] = Math.min(c.value, room)
      used[c.sbi] = (used[c.sbi] || 0) + capped[c.id]
    })
  const effValue = function (c) { return capped[c.id] === undefined ? c.value : capped[c.id] }
  const rows = cases.map(function (c) {
    const status = waterC11StatusOf(c, maps)
    const live = status === 'Application received'
    return Object.assign({}, c, {
      dateVal: grassDateVal(c.date), status: status, tag: WATERC11_STATUS_TAG[status], live: live,
      removed: status === 'Rejected' || status === 'Rejected as duplicate', multi: sbiCount[c.sbi] > 1,
      value: effValue(c), originalValue: c.value, originalDisplay: wdGbp(c.value), capped: effValue(c) !== c.value,
      valueDisplay: wdGbp(effValue(c)), valueK: (effValue(c) / 1000).toFixed(1),
      stage: status === 'Progressed' ? 'Agreement' : (live ? 'Application' : '—')
    })
  })
  rows.sort(function (a, b) { return (WATERC11_STATUS_ORDER.indexOf(a.status) - WATERC11_STATUS_ORDER.indexOf(b.status)) || (b.score - a.score) || (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1) })
  let running = 0
  const tiers = []
  rows.forEach(function (r, i) {
    r.rank = i + 1
    if (!r.live) { r.cumulative = null; r.cumulativeDisplay = '–'; return }
    running += r.value
    r.cumulative = running
    r.cumulativeDisplay = wdGbp(running)
    const t = tiers[tiers.length - 1]
    if (t && t.score === r.score) { t.count++; t.cumulative = running } else tiers.push({ score: r.score, count: 1, cumulative: running })
  })
  return { rows: rows, tiers: tiers, answers: answers }
}
// What "within the budget" means for a budget: every live application at or above the
// lowest score whose whole tier fits.
// Attrition %: the number of cases that fit the budget (whole score groups) is increased by
// the attrition % (25% -> about a quarter more cases), then rounded to the nearest whole
// score group, so the line moves down. Alternatively a pass score can be set directly, which
// gives the same result as the attrition % that reaches it (the implied attrition).
// Never a split group; never fewer cases than the budget fits; never more than 100% extra.
function waterC11MaxAttrition () { return Infinity } // any score can be used, no attrition limit
function waterC11WithinBudget (base, budget, attrition, pass, maxAttrition) {
  attrition = attrition || 0
  const tiers = base.tiers
  let k0 = 0
  while (k0 < tiers.length && tiers[k0].cumulative <= budget) k0++
  const cc = []
  tiers.reduce(function (n, t, idx) { n += t.count; cc[idx] = n; return n }, 0)
  const baseCount = k0 ? cc[k0 - 1] : 0
  let k = k0
  if ((baseCount || maxAttrition === Infinity) && pass !== null && pass !== undefined) {
    // cases at or above the pass score
    let idx = -1
    tiers.forEach(function (t, n) { if (t.score >= pass) idx = n })
    k = maxAttrition === Infinity && idx >= 0 ? idx + 1 : Math.max(k0, idx + 1)
  } else if (attrition && baseCount) {
    const target = baseCount * (1 + attrition / 100)
    let best = k0
    let bestDiff = Math.abs(baseCount - target)
    for (let t = k0; t < tiers.length; t++) {
      const diff = Math.abs(cc[t] - target)
      if (diff <= bestDiff) { best = t + 1; bestDiff = diff }
      if (cc[t] > target) break
    }
    k = best
  }
  while (k > k0 && baseCount && (cc[k - 1] / baseCount - 1) * 100 > maxAttrition) k--
  const impliedAttrition = baseCount && k ? Math.max(0, Math.round((cc[k - 1] / baseCount - 1) * 100)) : 0
  const minScore = k ? tiers[k - 1].score : null
  const within = minScore === null ? [] : base.rows.filter(function (r) { return r.live && r.score >= minScore })
  const allocated = k ? tiers[k - 1].cumulative : 0
  return {
    budget: budget, attrition: impliedAttrition, baseCount: baseCount, target: Math.round(baseCount * (1 + impliedAttrition / 100)),
    minScore: minScore, withinCount: within.length, allocated: allocated, unspent: budget - allocated,
    toProgress: within.filter(function (r) { return r.status === 'Application received' })
  }
}
function waterC11PassParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? null : n
}
function waterC11AttritionParam (v, maxAttrition) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? 0 : Math.min(maxAttrition, n)
}
function waterC11BudgetParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? WATERC11_DEFAULT_BUDGET : n
}
// Issues for Clean the list: one per SBI with more than one application. Four states: Not started; In progress (the Set to
// In progress button); Completed (Mark as completed); Check again (a new application arrived on a Completed issue).
// Contacting the customer does not change the state.
function waterC11Issues (req, base) {
  const d = (req.session && req.session.data) || {}
  const st = d.waterC11IssueState || {}
  const issueMap = {}
  base.rows.forEach(function (r) { if (r.multi) (issueMap[r.sbi] = issueMap[r.sbi] || []).push(r) })
  return Object.keys(issueMap).sort().map(function (sbi) {
    const rs = issueMap[sbi]
    // Value of the applications still open: withdrawn and rejected (incl. as duplicate) cases are left out
    const liveValue = rs.filter(function (r) { return !/^(Withdrawn|Rejected)/.test(r.status) }).reduce(function (n, r) { return n + r.originalValue }, 0)
    // e.g. '2 withdrawn, 1 rejected', shown after the number of applications
    const outNote = ['Withdrawn', 'Rejected'].map(function (word) {
      const n = rs.filter(function (r) { return r.status.indexOf(word) === 0 }).length
      return n ? n + ' ' + word.toLowerCase() : ''
    }).filter(Boolean).join(', ')
    return { sbi: sbi, business: base.answers.waterBusinessName(rs[0]), who: (d.waterC11Who || {})[sbi] || '', count: rs.length, outNote: outNote, valueDisplay: wdGbp(liveValue), lastContact: (((d.waterC11GroupNotes || {})[sbi] || []).filter(function (n) { return n.kind === 'contacted' })[0] || {}).display || '', state: st[sbi] === 'complete' ? 'done' : (st[sbi] === 'recheck' ? 'recheck' : (st[sbi] === 'open' ? 'started' : 'new')) }
  })
}
// Window closed scenario: the cleaning from the window-open state is done (duplicates rejected, issues
// owned and completed) and only the late application on SBI 613048257 is left open. Switching back to
// Window open takes the seeded work out again so that state starts with three open issues.
const WATERC11_SEED = {
  rejected: { '300245': '301489', '301085': '301489', '300348': '301305', '300819': '301483' },
  who: { '244666513': 'M Walker', '824231248': 'R Singh', '613048257': 'A Jones' },
  state: { '244666513': 'complete', '824231248': 'complete', '613048257': 'recheck' }
}
function waterC11SeedWindow (req, state) {
  const d = waterC11Session(req)
  const cases = require(waterC11CasesPath).cases
  const idOf = function (seed) { const c = cases.filter(function (x) { return String(x.seed) === seed })[0]; return c ? c.id : null }
  if (state === 'closed' && !d.waterC11ClosedSeeded) {
    const now = new Date()
    d.waterC11ClosedSeeded = true
    Object.keys(WATERC11_SEED.rejected).forEach(function (seed) {
      const id = idOf(seed)
      if (!id || d.waterC11Removed[id]) return
      const sbi = cases.filter(function (c) { return c.id === id })[0].sbi
      const by = (d.waterC11Who || {})[sbi] || WATERC11_SEED.who[sbi] || WATERC11_USER
      const note = 'Duplicate of ' + idOf(WATERC11_SEED.rejected[seed]) + ' found while cleaning the list.'
      d.waterC11Removed[id] = { ts: now.getTime(), display: waterC11Stamp(now), iso: now.toISOString(), by: by, note: note, noteId: 'seed' + id }
      d.waterC11Notes[id] = [{ id: 'seed' + id, ts: now.getTime(), display: waterC11Stamp(now), iso: now.toISOString(), reason: 'Application rejected', note: note, by: by, kind: 'rejected' }].concat(d.waterC11Notes[id] || [])
    })
    d.waterC11Who = d.waterC11Who || {}
    Object.keys(WATERC11_SEED.who).forEach(function (sbi) { if (!d.waterC11Who[sbi]) d.waterC11Who[sbi] = WATERC11_SEED.who[sbi] })
    Object.keys(WATERC11_SEED.state).forEach(function (sbi) { if (!d.waterC11IssueState[sbi]) d.waterC11IssueState[sbi] = WATERC11_SEED.state[sbi] })
  } else if (state === 'open' && d.waterC11ClosedSeeded) {
    d.waterC11ClosedSeeded = false
    Object.keys(WATERC11_SEED.rejected).forEach(function (seed) {
      const id = idOf(seed)
      if (!id) return
      delete d.waterC11Removed[id]; delete d.waterC11Notes[id]
    })
    Object.keys(WATERC11_SEED.who).forEach(function (sbi) { delete (d.waterC11Who || {})[sbi] })
    Object.keys(WATERC11_SEED.state).forEach(function (sbi) {
      delete d.waterC11IssueState[sbi]
      delete (d.waterC11GroupNotes || {})[sbi]
      // Contact notes on the issue's cases go with its state.
      cases.filter(function (c) { return c.sbi === sbi }).forEach(function (c) {
        if ((d.waterC11Notes || {})[c.id]) d.waterC11Notes[c.id] = d.waterC11Notes[c.id].filter(function (n) { return n.kind !== 'contacted' && n.kind !== 'resolved' && n.kind !== 'issue-note' })
      })
    })
  }
}
function waterC11View (req) {
  const d = req.session && req.session.data
  if (d) delete d.waterC11Flash // opening the list means a removal banner has gone
  if (d && (req.query.window === 'open' || req.query.window === 'closed')) {
    // Closing goes through waterC11CloseWindow, so a Completed issue with a new application becomes Check again.
    if (req.query.window === 'closed') waterC11CloseWindow(req)
    d.waterC11Window = req.query.window
    req.res.locals.waterC11Scenario = req.query.window === 'closed' ? 'current' : 'early'
    waterC11SeedWindow(req, req.query.window)
  }
  const tab = WATERC11_TABS.indexOf(req.query.tab) === -1 ? 'dedupe' : req.query.tab
  const base = waterC11Ranked(req)
  let rows = base.rows.slice()
  if (tab === 'dedupe') rows = rows.filter(function (r) { return r.multi })
  // Withdrawn and rejected cases are not part of the modelled list; All cases still has every one.
  if (tab === 'ranking') rows = rows.filter(waterC11InModel)
  if (tab === 'all') rows.forEach(function (r) { r.business = base.answers.waterBusinessName(r) })
  const search = (req.query.searchWater !== undefined ? req.query.searchWater : '').toString()
  const term = search.trim().toLowerCase()
  if (term) rows = rows.filter(function (r) { return r.id.toLowerCase().indexOf(term) !== -1 || r.sbi.indexOf(term) !== -1 })
  // Default orders: ranking = the ranking itself, dedupe = grouped by SBI, all = by date, most recent first.
  const keys = WATERC11_SORT_KEYS[tab]
  const defaultSort = tab === 'ranking' ? 'rank' : (tab === 'dedupe' ? 'sbi' : 'date')
  const sort = keys.indexOf(req.query.sort) === -1 ? defaultSort : req.query.sort
  const dir = req.query.dir === 'desc' || (tab === 'all' && keys.indexOf(req.query.sort) === -1) ? 'desc' : 'asc'
  if (sort !== 'rank') {
    const f = dir === 'desc' ? -1 : 1
    const val = function (r) {
      if (sort === 'date') return r.dateVal
      if (sort === 'value') return r.originalValue
      if (sort === 'cumulative') return r.cumulative === null ? Infinity : r.cumulative
      if (sort === 'business') return String(r.business).toLowerCase()
      return r[sort]
    }
    rows.sort(function (a, b) {
      const av = val(a); const bv = val(b)
      const c = av < bv ? -1 : av > bv ? 1 : 0
      // within a group (e.g. one SBI) show the best score first
      return c * f || (b.score - a.score) || (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1)
    })
  }
  const flash = d && d.waterC11ListFlash
  if (d) delete d.waterC11ListFlash
  // The state of the application window: 'open' (inputs can change, the list cannot be progressed)
  // or 'closed' (the modelled list can be progressed). Set from the index links, then remembered.
  const windowState = (d && d.waterC11Window) || 'open'
  // SBIs where capping has occurred (the applications add up to more than the cap).
  const bySbi = {}
  base.rows.forEach(function (r) { if (r.live) (bySbi[r.sbi] = bySbi[r.sbi] || []).push(r) })
  const cappedSbis = []
  const capSeen = {}
  base.rows.forEach(function (r) {
    if (!r.capped || capSeen[r.sbi]) return
    capSeen[r.sbi] = true
    const rs = base.rows.filter(function (x) { return x.sbi === r.sbi && (x.live || x.status === 'Progressed') })
    cappedSbis.push({
      sbi: r.sbi, business: base.answers.waterBusinessName(r), count: rs.length,
      cappedCount: rs.filter(function (x) { return x.capped }).length,
      totalDisplay: wdGbp(rs.reduce(function (t, x) { return t + x.originalValue }, 0)),
      cappedTotalDisplay: wdGbp(rs.reduce(function (t, x) { return t + x.value }, 0))
    })
  })
  cappedSbis.sort(function (a, b) { return a.sbi < b.sbi ? -1 : 1 })
  // "Cleaning finished" is recorded once from Clean the list; the success banner shows once on Scoring and ranking.
  const cleaning = (d && d.waterC11CleaningFinished) || null
  const cleanFlash = !!(d && d.waterC11CleanFlash)
  if (d && tab === 'ranking') delete d.waterC11CleanFlash
  // Readiness summary inputs: scores of applications still awaiting a decision, and SBIs with more than one of them.
  const liveScores = base.rows.filter(function (r) { return r.status === 'Application received' }).map(function (r) { return r.score })
  const multiSbis = []
  Object.keys(bySbi).forEach(function (sbi) { if (bySbi[sbi].length > 1) multiSbis.push(bySbi[sbi].map(function (r) { return r.score })) })
  // SBIs with more than one application, for the "Review a single SBI" autocomplete on Clean the list.
  const sbiOptions = []
  const seenOpt = {}
  base.rows.forEach(function (r) {
    if (!r.multi || seenOpt[r.sbi]) return
    seenOpt[r.sbi] = true
    sbiOptions.push({ sbi: r.sbi, business: base.answers.waterBusinessName(r) })
  })
  sbiOptions.sort(function (x, y) { return x.sbi < y.sbi ? -1 : 1 })
  // Every SBI on the list, for the search autocomplete on Model the list.
  const allSbiOptions = []
  const seenAll = {}
  base.rows.filter(waterC11InModel).forEach(function (r) {
    if (seenAll[r.sbi]) return
    seenAll[r.sbi] = true
    allSbiOptions.push({ sbi: r.sbi, business: base.answers.waterBusinessName(r) })
  })
  allSbiOptions.sort(function (x, y) { return x.sbi < y.sbi ? -1 : 1 })
  // All cases search suggestions: every Case ID, then every SBI once.
  const caseOptions = tab !== 'all' ? [] : base.rows.map(function (r) { return { value: r.id, business: base.answers.waterBusinessName(r) } })
    .concat(base.rows.filter(function (r, n) { return base.rows.findIndex(function (x) { return x.sbi === r.sbi }) === n }).map(function (r) { return { value: r.sbi, business: base.answers.waterBusinessName(r) } }))
  const issues = waterC11Issues(req, base)
  const issuesDone = issues.filter(function (j) { return j.state === 'done' }).length
  return { caseOptions: caseOptions, issues: issues, issuesDone: issuesDone, sbiOptions: sbiOptions, cleaning: cleaning, cleanFlash: cleanFlash, liveScores: liveScores, multiSbis: multiSbis, openIssues: issues.length - issuesDone, allSbiOptions: allSbiOptions, cappedSbis: cappedSbis, windowState: windowState, cap: WATERC11_SBI_CAP, capDisplay: wdGbp(WATERC11_SBI_CAP), tab: tab, rows: rows, total: rows.length, sort: sort, dir: dir, search: search, tiers: base.tiers, defaultBudget: WATERC11_DEFAULT_BUDGET, flash: flash || null }
}
// An issue: the applications on one SBI. A Completed issue is read only, with Re-open checks.
function waterC11IssueRows (base, sbi) {
  return base.rows.filter(function (r) { return r.sbi === sbi && r.multi }).sort(function (a, b) { return (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1) })
}
// Who owns an issue: one of four caseworkers, or blank. Set from the Assign screen.
const WATERC11_WHO = ['A Jones', 'M Walker', 'R Singh', 'T Okafor']
// Assign screen (same pattern as Grasslands): tick issues on Clean the list, choose Assign, pick a caseworker.
function waterC11SelectedSbis (req) {
  const v = req.query.sbi
  return (Array.isArray(v) ? v : (v ? [v] : [])).map(String).filter(function (x) { return /^[0-9]+$/.test(x) })
}
router.get('/WaterManagementC11/issue-assign', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const ids = waterC11SelectedSbis(req)
  const picked = waterC11Issues(req, waterC11Ranked(req)).filter(function (j) { return ids.indexOf(j.sbi) !== -1 })
  const selected = picked.map(function (j) {
    return Object.assign({}, j, { removeIds: picked.filter(function (o) { return o.sbi !== j.sbi }).map(function (o) { return o.sbi }) })
  })
  if (!selected.length) return res.redirect('/WaterManagementC11/caselist?tab=dedupe&assignError=1')
  res.render('WaterManagementC11/assign', { openIssues: waterC11Issues(req, waterC11Ranked(req)).filter(function (j) { return j.state !== 'done' }).length, selected: selected, caseworkers: WATERC11_WHO, anyAssigned: selected.some(function (j) { return j.who }) })
})
router.get('/WaterManagementC11/issue-assign-confirm', function (req, res) {
  const d = req.session.data
  d.waterC11Who = d.waterC11Who || {}
  const who = String(req.query.assignee || '')
  if (WATERC11_WHO.indexOf(who) !== -1) {
    waterC11SelectedSbis(req).forEach(function (sbi) { d.waterC11Who[sbi] = who })
  }
  req.session.save(function () { res.redirect('/WaterManagementC11/caselist?tab=dedupe') })
})
// Compare every application on one SBI side by side (opens in a new tab from the issue).
router.get('/WaterManagementC11/compare', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterC11Ranked(req)
  const rows = waterC11IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementC11/caselist?tab=dedupe')
  const compare = require('./data/water-compare.js').buildCompare(rows, require(waterC11AnswersPath).waterApplication)
  res.render('WaterManagementC11/compare', { sbi: sbi, business: base.answers.waterBusinessName(rows[0]), compare: compare })
})
// Download the same comparison as a CSV: one row per question, one column per application.
router.get('/WaterManagementC11/compare.csv', function (req, res) {
  const sbi = String(req.query.sbi || '')
  const base = waterC11Ranked(req)
  const rows = waterC11IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementC11/caselist?tab=dedupe')
  const compare = require('./data/water-compare.js').buildCompare(rows, require(waterC11AnswersPath).waterApplication)
  const clean = function (v) {
    if (v === null || v === undefined) return 'Not asked'
    return String(v).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&middot;/g, '-').replace(/&nbsp;/g, ' ').replace(/&pound;/g, '£').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').trim()
  }
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Section', 'Question'].concat(compare.cases.map(function (c) { return 'Case ' + c.id })).map(q).join(',')]
  compare.sections.forEach(function (sec) {
    sec.rows.forEach(function (r) { lines.push([sec.title, r.label].concat(r.values.map(clean)).map(q).join(',')) })
  })
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="compare-sbi-' + sbi + '.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.get('/WaterManagementC11/issue', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterC11Ranked(req)
  const rows = waterC11IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementC11/caselist?tab=dedupe')
  const d = waterC11Session(req)
  // What each application is asking to build, from its application data (shown in the issue table).
  const waterApp = require(waterC11AnswersPath).waterApplication
  rows.forEach(function (r) {
    const app = waterApp(r)
    const resType = app.items.chosen.filter(function (x) { return /reservoir/i.test(x) })[0]
    r.reservoir = app.items.reservoir ? (resType || 'Reservoir') + ', ' + app.items.reservoir : ''
    r.tank = app.items.tank || ''
    r.pipework = app.items.main || ''
    r.sources = (app.waterSources || []).join(', ')
    r.loc = app.loc
  })
  // Capping issue: the open applications on this SBI (not withdrawn or rejected) add up to more than the £300K cap
  const openTotal = rows.filter(function (r) { return !/^(Withdrawn|Rejected)/.test(r.status) }).reduce(function (n, r) { return n + r.originalValue }, 0)
  res.render('WaterManagementC11/issue', { view: { tiers: base.tiers, defaultBudget: WATERC11_DEFAULT_BUDGET }, openIssues: waterC11Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, capping: openTotal > WATERC11_SBI_CAP, openTotalDisplay: wdGbp(openTotal), capDisplay: wdGbp(WATERC11_SBI_CAP), sbi: sbi, business: base.answers.waterBusinessName(rows[0]), started: d.waterC11IssueState[sbi] === 'open', rows: rows, complete: d.waterC11IssueState[sbi] === 'complete', recheck: d.waterC11IssueState[sbi] === 'recheck', groupNotes: (d.waterC11GroupNotes || {})[sbi] || [], who: (d.waterC11Who || {})[sbi] || '' })
})
// Set to In progress: Not started -> In progress. Only then are Contact customer and Mark as completed offered.
router.post('/WaterManagementC11/issue-start', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterC11Session(req)
  const state = d.waterC11IssueState[sbi]
  if (waterC11IssueRows(waterC11Ranked(req), sbi).length && state !== 'complete' && state !== 'recheck') d.waterC11IssueState[sbi] = 'open'
  req.session.save(function () { res.redirect('/WaterManagementC11/issue?sbi=' + encodeURIComponent(sbi)) })
})
// An issue the customer can be contacted about: In progress or Check again.
function waterC11CanContact (d, sbi) { return /^(open|recheck)$/.test(d.waterC11IssueState[sbi] || '') }
// Contact customer: the caseworker has already written to the customer in the CRM. A page asks for the CRM case ID
// (mandatory) and a note (optional). Confirm adds them to the issue's Group notes (the status does not change) and adds them as a case note to
// every case on the SBI. The note itself is not shown on the issue screens.
function waterC11RenderContact (req, res, sbi, extra) {
  const base = waterC11Ranked(req)
  const rows = waterC11IssueRows(base, sbi)
  res.render('WaterManagementC11/issue-contact', Object.assign({ caseIds: rows.map(function (r) { return r.id }).join(', ') }, { openIssues: waterC11Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, sbi: sbi, business: base.answers.waterBusinessName(rows[0]), count: rows.length, capDisplay: wdGbp(WATERC11_SBI_CAP), crmId: '', contactNote: '', error: '' }, extra || {}))
}
router.get('/WaterManagementC11/issue-contact', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const d = waterC11Session(req)
  if (!waterC11IssueRows(waterC11Ranked(req), sbi).length) return res.redirect('/WaterManagementC11/caselist?tab=dedupe')
  if (!waterC11CanContact(d, sbi)) return res.redirect('/WaterManagementC11/issue?sbi=' + encodeURIComponent(sbi))
  waterC11RenderContact(req, res, sbi)
})
router.post('/WaterManagementC11/issue-contact', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterC11Session(req)
  const rows = waterC11IssueRows(waterC11Ranked(req), sbi)
  const back = '/WaterManagementC11/issue?sbi=' + encodeURIComponent(sbi)
  if (!rows.length || !waterC11CanContact(d, sbi)) return res.redirect(back)
  const crmId = String(req.body.crmId || '').trim().slice(0, 40)
  const contactNote = String(req.body.contactNote || '').replace(/\r\n/g, '\n').trim()
  if (!crmId) return waterC11RenderContact(req, res, sbi, { contactNote: contactNote, error: 'Enter the CRM case ID' })
  const now = new Date()
  const rec = { id: String(now.getTime()), ts: now.getTime(), display: waterC11Stamp(now), iso: now.toISOString(), reason: 'Customer contacted', note: 'CRM case ID: ' + crmId + (contactNote ? '\n\n' + contactNote : ''), by: waterC11Author(d, sbi), kind: 'contacted' }
  rows.forEach(function (row) { d.waterC11Notes[row.id] = [Object.assign({}, rec)].concat(d.waterC11Notes[row.id] || []) })
  d.waterC11GroupNotes[sbi] = [Object.assign({}, rec)].concat(d.waterC11GroupNotes[sbi] || [])
  req.session.save(function () { res.redirect(back) })
})
// Add note: a note on the issue (In progress or Check again) without contacting the customer. No CRM case ID.
function waterC11RenderNote (req, res, sbi, error) {
  const base = waterC11Ranked(req)
  const rows = waterC11IssueRows(base, sbi)
  res.render('WaterManagementC11/issue-note', { openIssues: waterC11Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, sbi: sbi, business: base.answers.waterBusinessName(rows[0]), count: rows.length, error: error || '' })
}
router.get('/WaterManagementC11/issue-note', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const d = waterC11Session(req)
  if (!waterC11IssueRows(waterC11Ranked(req), sbi).length) return res.redirect('/WaterManagementC11/caselist?tab=dedupe')
  if (!waterC11CanContact(d, sbi)) return res.redirect('/WaterManagementC11/issue?sbi=' + encodeURIComponent(sbi))
  waterC11RenderNote(req, res, sbi)
})
router.post('/WaterManagementC11/issue-note', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterC11Session(req)
  const rows = waterC11IssueRows(waterC11Ranked(req), sbi)
  const back = '/WaterManagementC11/issue?sbi=' + encodeURIComponent(sbi)
  if (!rows.length || !waterC11CanContact(d, sbi)) return res.redirect(back)
  const text = String(req.body.issueNote || '').trim()
  if (!text) return waterC11RenderNote(req, res, sbi, 'Enter a note')
  const now = new Date()
  const rec = { id: String(now.getTime()), ts: now.getTime(), display: waterC11Stamp(now), iso: now.toISOString(), reason: 'Note added', note: text, by: waterC11Author(d, sbi), kind: 'issue-note' }
  rows.forEach(function (row) { d.waterC11Notes[row.id] = [Object.assign({}, rec)].concat(d.waterC11Notes[row.id] || []) })
  d.waterC11GroupNotes[sbi] = [Object.assign({}, rec)].concat(d.waterC11GroupNotes[sbi] || [])
  req.session.save(function () { res.redirect(back) })
})
// Completed: always asks first, whatever state the issue is in.
router.get('/WaterManagementC11/issue-complete', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterC11Ranked(req)
  const rows = waterC11IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementC11/caselist?tab=dedupe')
  const d = waterC11Session(req)
  if (d.waterC11IssueState[sbi] === 'complete') return res.redirect('/WaterManagementC11/issue?sbi=' + sbi)
  res.render('WaterManagementC11/issue-complete', { openIssues: waterC11Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, sbi: sbi, business: base.answers.waterBusinessName(rows[0]), count: rows.length })
})
router.post('/WaterManagementC11/issue-complete', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterC11Session(req)
  const rows = waterC11IssueRows(waterC11Ranked(req), sbi)
  if (rows.length && d.waterC11IssueState[sbi] !== 'complete') {
    d.waterC11IssueState[sbi] = 'complete'
    // The note is optional: nothing is recorded without one.
    const text = String(req.body.resolveNote || '').replace(/\r\n/g, '\n').trim()
    if (text) {
      const now = new Date()
      const rec = { id: String(now.getTime()), ts: now.getTime(), display: waterC11Stamp(now), iso: now.toISOString(), reason: 'Marked as completed', note: text, by: waterC11Author(d, sbi), kind: 'resolved' }
      rows.forEach(function (row) { d.waterC11Notes[row.id] = [Object.assign({}, rec)].concat(d.waterC11Notes[row.id] || []) })
      d.waterC11GroupNotes[sbi] = [Object.assign({}, rec)].concat(d.waterC11GroupNotes[sbi] || [])
    }
  }
  req.session.save(function () { res.redirect('/WaterManagementC11/caselist?tab=dedupe') })
})
// Start page for the Water grant: budget stats and bar, the number of cleaning issues, a link to the tabbed page.
router.get('/WaterManagementC11/start', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const view = waterC11View(req)
  const counts = { new: 0, started: 0, done: 0, recheck: 0 }
  view.issues.forEach(function (j) { counts[j.state] = (counts[j.state] || 0) + 1 })
  res.render('WaterManagementC11/start', { view: view, counts: counts })
})
router.get('/WaterManagementC11/caselist', function (req, res) {
  res.set('Cache-Control', 'no-store')
  res.render('WaterManagementC11/caselist', { view: waterC11View(req), assignError: req.query.assignError === '1' })
})

// Progress list: moves every application currently within the budget (the budget the
// caseworker has set on the page) to Progressed. Confirmation page first.
// Download the modelled list as a CSV: every case in ranking order with the budget line the page is
// showing (budget, attrition and pass score come from the page, as they do for Progress list).
router.get('/WaterManagementC11/ranking.csv', function (req, res) {
  const base = waterC11Ranked(req)
  const plan = waterC11WithinBudget(base, waterC11BudgetParam(req.query.budget), waterC11AttritionParam(req.query.attrition, waterC11MaxAttrition()), waterC11PassParam(req.query.pass), waterC11MaxAttrition())
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Rank', 'Case ID', 'SBI', 'Score (%)', 'Grant value', 'Capped value', 'Cumulative value', 'Date', 'Status', 'Within the budget line'].map(q).join(',')]
  base.rows.filter(waterC11InModel).forEach(function (r) {
    const inLine = r.live && plan.minScore !== null && r.score >= plan.minScore
    lines.push([r.rank, r.id, r.sbi, r.score, r.originalValue, r.capped ? r.value : '', r.cumulative === null ? '' : r.cumulative, r.date, r.status, r.live ? (inLine ? 'Yes' : 'No') : ''].map(q).join(','))
  })
  lines.push('')
  lines.push([q('Total budget'), q(plan.budget), q('Allocated'), q(plan.allocated), q('Minimum score'), q(plan.minScore === null ? '' : plan.minScore)].join(','))
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="scoring-and-ranking.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.get('/WaterManagementC11/progress-list', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const plan = waterC11WithinBudget(waterC11Ranked(req), waterC11BudgetParam(req.query.budget), waterC11AttritionParam(req.query.attrition, waterC11MaxAttrition()), waterC11PassParam(req.query.pass), waterC11MaxAttrition())
  const issues = waterC11Issues(req, waterC11Ranked(req))
  const open = issues.filter(function (j) { return j.state !== 'done' })
  res.render('WaterManagementC11/progress-list', { openIssues: open.length, totalIssues: issues.length, plan: plan, budgetDisplay: wdGbp(plan.budget), allocatedDisplay: wdGbp(plan.allocated), unspentDisplay: wdGbp(Math.abs(plan.unspent)) })
})
// CSV of the applications the confirmation page is about to progress (same budget, attrition, pass and minimum score).
router.get('/WaterManagementC11/progress-list.csv', function (req, res) {
  const base = waterC11Ranked(req)
  const plan = waterC11WithinBudget(base, waterC11BudgetParam(req.query.budget), waterC11AttritionParam(req.query.attrition, waterC11MaxAttrition()), waterC11PassParam(req.query.pass), waterC11MaxAttrition())
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Rank', 'Case ID', 'SBI', 'Business', 'Score (%)', 'Value (GBP)', 'Capped value (GBP)', 'Cumulative value (GBP)', 'Date', 'Reservoir', 'Water storage tank', 'Distribution main', 'Total item cost (GBP)', 'Items'].join(',')]
  plan.toProgress.forEach(function (r) {
    const it = base.answers.waterApplication(r).items
    lines.push([r.rank, r.id, r.sbi, q(base.answers.waterBusinessName(r)), r.score, r.originalValue, r.capped ? r.value : '', r.cumulative, q(r.date), q(it.reservoir || ''), q(it.tank || ''), q(it.main || ''), it.rawTotal, q((it.lines || []).join(';\n'))].join(','))
  })
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="applications-to-progress.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.post('/WaterManagementC11/progress-list', function (req, res) {
  const plan = waterC11WithinBudget(waterC11Ranked(req), waterC11BudgetParam(req.body.budget), waterC11AttritionParam(req.body.attrition, waterC11MaxAttrition()), waterC11PassParam(req.body.pass), waterC11MaxAttrition())
  const d = waterC11Session(req)
  d.waterC11Progressed = d.waterC11Progressed || {}
  const now = new Date()
  plan.toProgress.forEach(function (r) {
    d.waterC11Progressed[r.id] = { ts: now.getTime(), display: waterC11Stamp(now), iso: now.toISOString(), by: waterC11Author(d, r.sbi), budget: plan.budget, attrition: plan.attrition }
  })
  d.waterC11ListFlash = { count: plan.toProgress.length, budget: wdGbp(plan.budget), attrition: plan.attrition, minScore: plan.minScore }
  // Save before redirecting (the kit writes session files after the redirect goes out).
  req.session.save(function () { res.redirect('/WaterManagementC11/caselist?tab=ranking') })
})

// Application page for a case on the list (one accordion section per application
// question). All the made-up answers and scores come from
// data/water-management-answers.js, which also drives the caselist Score column.
const waterC11AnswersPath = path.join(__dirname, 'data', 'water-management-c11-answers.js')
// Old standalone application URL: every application is a case now, so open its tab.
router.get('/WaterManagementC11/application', function (req, res) {
  res.redirect('/WaterManagementC11/case/application?id=' + encodeURIComponent(req.query.id || ''))
})

// ============================================================
// Water management CASES (every one of the 200 applications).
// A case has Tasks / Application / Timeline / Notes, in the Grasslands order.
//   Tasks: a task list with ONE task, "Check for duplication" (decision: No duplicate ->
//   status Complete, Duplicate -> red Duplicate tag), then an Outcome with three options -
//   Remove application, Withdraw application, Progress application. An outcome does not
//   need the task to be done first (it can be done offline). Picking one reveals its
//   mandatory note on this Tasks screen; Continue opens a confirmation page showing the
//   note, and Confirm records it. An outcome is final: the case reloads as "Case removed / withdrawn /
//   progressed" with a success banner (shown once).
// Kept in the session:
//   data.waterC11Dup[id]       = { decision: 'duplicate' | 'no-duplicate', ts, display, iso, by }
//   data.waterC11Removed[id]   = outcome record  -> status Rejected
//   data.waterC11Rejected[id]  = outcome record  -> status Rejected as duplicate
//   data.waterC11WithdrawnDup[id] -> Withdrawn as duplicate;  data.waterC11Returned[id] -> Returned to customer
//   data.waterC11Withdrawn[id] = outcome record  -> status Withdrawn
//   data.waterC11Progressed[id]= outcome record (or a bulk record from Progress list, no note)
//   data.waterC11Notes[id]     = [ { id, ts, display, iso, reason, note, by, kind } ]  newest first
// outcome record = { ts, display, iso, by, note, noteId }
// ============================================================
const WATERC11_USER = 'A Jones'
const WATERC11_OUTCOMES = {
  withdraw: {
    store: 'waterC11Withdrawn', kind: 'withdrawn', menu: 'Withdraw application', menuHint: 'The applicant has withdrawn it. Takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to withdraw this application?',
    bullets: ['mark it as withdrawn', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for withdrawing this application.',
    button: 'Confirm withdrawal', error: 'Enter a note explaining why this application is being withdrawn',
    reason: 'Application withdrawn', title: 'Case withdrawn', done: 'withdrawn',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Withdrawn'
  },
  withdrawdup: {
    store: 'waterC11WithdrawnDup', kind: 'withdrawn-duplicate', menu: 'Withdraw as duplicate', menuHint: 'The applicant has withdrawn it because it is a duplicate. Takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to withdraw this application as a duplicate?',
    bullets: ['mark it as withdrawn as a duplicate', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for withdrawing this application as a duplicate.',
    button: 'Confirm withdrawal', error: 'Enter a note explaining why this application is being withdrawn as a duplicate',
    reason: 'Application withdrawn as a duplicate', title: 'Case withdrawn as a duplicate', done: 'withdrawn as a duplicate',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Withdrawn'
  },
  reject: {
    store: 'waterC11Removed', kind: 'rejected', menu: 'Reject application', menuHint: 'Rejects it, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to reject this application?',
    bullets: ['reject the application', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for rejecting this application.',
    button: 'Confirm rejection', error: 'Enter a note explaining why you are rejecting this application',
    reason: 'Application rejected', title: 'Case rejected', done: 'rejected',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Rejected'
  },
  rejectdup: {
    store: 'waterC11Rejected', kind: 'rejected-duplicate', menu: 'Reject as duplicate', menuHint: 'Rejects it as a duplicate, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to reject this application as a duplicate?',
    bullets: ['reject it as a duplicate', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for rejecting this application as a duplicate.',
    button: 'Confirm rejection', error: 'Enter a note explaining why you are rejecting this application as a duplicate',
    reason: 'Application rejected as a duplicate', title: 'Case rejected as a duplicate', done: 'rejected as a duplicate',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Rejected'
  },
  return: {
    store: 'waterC11Returned', kind: 'returned', menu: 'Return to customer', menuHint: 'Sends it back to the customer, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to return this application to the customer?',
    bullets: ['return the application to the customer', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for returning this application to the customer.',
    button: 'Confirm return', error: 'Enter a note explaining why you are returning this application to the customer',
    reason: 'Application returned to customer', title: 'Case returned to customer', done: 'returned to the customer',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Returned'
  },
  // Not a decision a caseworker can make: only used to describe a case moved on by the bulk Progress list.
  progress: { store: 'waterC11Progressed', kind: 'progressed', title: 'Case progressed', done: 'progressed', after: 'It has moved to the next stage.', summary: 'Progressed' }
}
// The decisions offered on a case, in the order shown.
const WATERC11_MENU = ['withdraw', 'reject', 'return']
// Who a note or decision is recorded against: the person the SBI's issue is assigned to, otherwise the signed-in user.
function waterC11Author (d, sbi) {
  return (d.waterC11Who || {})[sbi] || WATERC11_USER
}
function waterC11Stamp (d) {
  const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  let h = d.getHours()
  const ap = h >= 12 ? 'pm' : 'am'
  h = h % 12 || 12
  return d.getDate() + ' ' + m[d.getMonth()] + ' ' + d.getFullYear() + ' at ' + h + ':' + String(d.getMinutes()).padStart(2, '0') + ap
}
function waterC11Session (req) {
  const d = req.session.data
  d.waterC11Rejected = d.waterC11Rejected || {}
  d.waterC11Capped = d.waterC11Capped || {}
  d.waterC11IssueState = d.waterC11IssueState || {}
  d.waterC11Removed = d.waterC11Removed || {}
  d.waterC11WithdrawnDup = d.waterC11WithdrawnDup || {}
  d.waterC11Returned = d.waterC11Returned || {}
  d.waterC11Withdrawn = d.waterC11Withdrawn || {}
  d.waterC11Progressed = d.waterC11Progressed || {}
  d.waterC11Notes = d.waterC11Notes || {}
  d.waterC11GroupNotes = d.waterC11GroupNotes || {} // customer contacts and resolve notes by SBI, newest first
  return d
}
// Context for a case page (any of the 200 applications), or null for an unknown ID.
function waterC11CaseCtx (req, id) {
  delete require.cache[require.resolve(waterC11CasesPath)]
  delete require.cache[require.resolve(waterC11AnswersPath)]
  const answers = require(waterC11AnswersPath)
  const cases = waterC11ScenarioCases(req)
  const c = cases.find(function (x) { return x.id === id })
  if (!c) return null
  const d = waterC11Session(req)
  const maps = waterC11Maps(req)
  const windowClosed = d.waterC11Window === 'closed'
  const others = cases.filter(function (x) { return x.sbi === c.sbi && (!x.closedOnly || windowClosed) }).map(function (x) {
    const st = waterC11StatusOf(x, maps)
    // likely: the same score and grant value as this case (from the data, so it does not
    // change when a case is removed and shows as 0%)
    return { id: x.id, isThis: x.id === id, status: st, tag: WATERC11_STATUS_TAG[st] }
  })
  const caseStatus = waterC11StatusOf(c, maps)
  // The one outcome record this case has, if any (a bulk Progress list record has no note).
  let outcome = null
  const typeOf = { 'Rejected as duplicate': 'rejectdup', 'Rejected': 'reject', 'Returned to customer': 'return', 'Withdrawn as duplicate': 'withdrawdup', 'Progressed': 'progress' }
  if (typeOf[caseStatus]) outcome = Object.assign({ type: typeOf[caseStatus] }, d[WATERC11_OUTCOMES[typeOf[caseStatus]].store][id])
  else if (caseStatus === 'Withdrawn' && d.waterC11Withdrawn[id]) outcome = Object.assign({ type: 'withdraw' }, d.waterC11Withdrawn[id])
  if (outcome && outcome.budget) outcome.budgetDisplay = wdGbp(outcome.budget)
  return {
    c: c, profile: answers.waterProfileFor(c), others: others, caseStatus: caseStatus,
    final: caseStatus !== 'Application received', outcome: outcome,
    seededWithdrawn: caseStatus === 'Withdrawn' && !d.waterC11Withdrawn[id],
    notes: d.waterC11Notes[id] || []
  }
}
function waterC11CaseOr (req, res, id) {
  res.set('Cache-Control', 'no-store')
  const ctx = waterC11CaseCtx(req, id)
  if (!ctx) res.redirect('/WaterManagementC11/caselist')
  return ctx
}
function waterC11GoTasks (res, id, extra) { res.redirect('/WaterManagementC11/case/tasks?id=' + id + (extra || '')) }

router.get('/WaterManagementC11/case/tasks', function (req, res) {
  const ctx = waterC11CaseOr(req, res, req.query.id)
  if (!ctx) return
  waterC11RenderTasks(req, res, ctx)
})
function waterC11RenderTasks (req, res, ctx, extra) {
  const d = waterC11Session(req)
  // The success banner belongs to the redirect straight after an outcome: show it once,
  // then clear the flag (and the page is no-store so Back never replays it).
  ctx.justDone = d.waterC11Flash === ctx.c.id
  delete d.waterC11Flash
  ctx.outcomeError = req.query.error === 'outcome'
  ctx.outcomes = WATERC11_OUTCOMES
  ctx.menu = WATERC11_MENU
  ctx.formType = ''      // the outcome picked when the form is shown again with an error
  ctx.formNotes = {}     // the notes typed so far, by outcome
  ctx.noteError = ''     // the outcome whose note is missing
  Object.assign(ctx, extra || {})
  res.render('WaterManagementC11/case/tasks', ctx)
}

// ----- the three outcomes -----
// 1. On Tasks the caseworker picks an outcome; each option reveals its note field (the
//    note is mandatory). 2. A confirmation page shows what will happen and the note.
//    3. Confirm records it. The chosen outcome + note wait in data.waterC11Pending[id].
router.post('/WaterManagementC11/case/outcome-choose', function (req, res) {
  const ctx = waterC11CaseOr(req, res, req.body.id)
  if (!ctx) return
  if (ctx.final) return waterC11GoTasks(res, ctx.c.id)
  const notes = {}
  WATERC11_MENU.forEach(function (k) { notes[k] = req.body['note-' + k] || '' })
  const type = req.body.type
  if (WATERC11_MENU.indexOf(type) === -1) return waterC11RenderTasks(req, res, ctx, { outcomeError: true, formNotes: notes })
  const text = String(notes[type]).trim()
  if (!text) return waterC11RenderTasks(req, res, ctx, { formType: type, formNotes: notes, noteError: type })
  const d = waterC11Session(req)
  d.waterC11Pending = d.waterC11Pending || {}
  d.waterC11Pending[ctx.c.id] = { type: type, note: text }
  req.session.save(function () { res.redirect('/WaterManagementC11/case/outcome?id=' + ctx.c.id) })
})
router.get('/WaterManagementC11/case/outcome', function (req, res) {
  const ctx = waterC11CaseOr(req, res, req.query.id)
  if (!ctx) return
  const pending = (waterC11Session(req).waterC11Pending || {})[ctx.c.id]
  if (ctx.final || !pending) return waterC11GoTasks(res, ctx.c.id)
  ctx.type = pending.type
  ctx.o = WATERC11_OUTCOMES[pending.type]
  ctx.note = pending.note
  res.render('WaterManagementC11/case/outcome', ctx)
})
router.post('/WaterManagementC11/case/outcome', function (req, res) {
  const ctx = waterC11CaseOr(req, res, req.body.id)
  if (!ctx) return
  const d = waterC11Session(req)
  const pending = (d.waterC11Pending || {})[ctx.c.id]
  if (ctx.final || !pending) return waterC11GoTasks(res, ctx.c.id)
  const o = WATERC11_OUTCOMES[pending.type]
  const now = new Date()
  const noteId = String(now.getTime())
  const rec = { ts: now.getTime(), display: waterC11Stamp(now), iso: now.toISOString(), by: waterC11Author(d, ctx.c.sbi), note: pending.note, noteId: noteId }
  d[o.store][ctx.c.id] = rec
  d.waterC11Notes[ctx.c.id] = [{ id: noteId, ts: rec.ts, display: rec.display, iso: rec.iso, reason: o.reason, note: pending.note, by: waterC11Author(d, ctx.c.sbi), kind: o.kind }].concat(d.waterC11Notes[ctx.c.id] || [])
  delete d.waterC11Pending[ctx.c.id]
  d.waterC11Flash = ctx.c.id
  // The kit keeps sessions in files and writes them AFTER the redirect headers have
  // gone out, so the next request could arrive before the outcome is stored. Save
  // first, then redirect.
  req.session.save(function () { waterC11GoTasks(res, ctx.c.id) })
})
router.get('/WaterManagementC11/case/remove', function (req, res) {
  waterC11GoTasks(res, encodeURIComponent(req.query.id || ''))
})


// ----- the other tabs -----
router.get('/WaterManagementC11/case/application', function (req, res) {
  const ctx = waterC11CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementC11/case/application', Object.assign(ctx, require(waterC11AnswersPath).waterApplication(ctx.c)))
})
router.get('/WaterManagementC11/case/timeline', function (req, res) {
  const ctx = waterC11CaseOr(req, res, req.query.id)
  if (!ctx) return
  const c = ctx.c
  // Application received: the case's date at a made-up working-hours time.
  const h = ((c.seed * 2654435761) >>> 0) >>> 9
  const recv = new Date(grassDateVal(c.date))
  recv.setHours(8 + h % 9, (h >>> 4) % 60)
  const titles = { capped: 'Capped value set', 'rejected-duplicate': 'Application rejected as a duplicate', rejected: 'Application rejected', 'withdrawn-duplicate': 'Application withdrawn as a duplicate', returned: 'Application returned to customer', withdrawn: 'Application withdrawn', progressed: 'Application progressed', note: 'Note added', contacted: 'Customer contacted', resolved: 'Marked as completed' }
  const events = ctx.notes.map(function (n) {
    return { title: titles[n.kind] || 'Note added', by: n.by, ts: n.ts, display: n.display, iso: n.iso, noteId: n.id }
  })
  // Progressed in bulk by Progress list (no note).
  if (ctx.outcome && ctx.outcome.type === 'progress' && !ctx.outcome.noteId) {
    events.push({ title: 'Application progressed', by: ctx.outcome.by, ts: ctx.outcome.ts, display: ctx.outcome.display, iso: ctx.outcome.iso })
  }
  if (ctx.seededWithdrawn) {
    // Withdrawn by the applicant a few days after it was received (made up from the ID).
    const w = new Date(recv.getTime() + (3 + (h >>> 3) % 20) * 86400000)
    w.setHours(9 + (h >>> 7) % 8, (h >>> 11) % 60)
    events.push({ title: 'Application withdrawn', by: 'the applicant', ts: w.getTime(), display: waterC11Stamp(w), iso: w.toISOString() })
  }
  events.push({ title: 'Application received', by: 'the applicant', ts: recv.getTime(), display: waterC11Stamp(recv), iso: recv.toISOString() })
  events.sort(function (a, b) { return b.ts - a.ts })
  ctx.events = events
  res.render('WaterManagementC11/case/timeline', ctx)
})
router.get('/WaterManagementC11/case/notes', function (req, res) {
  const ctx = waterC11CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementC11/case/notes', ctx)
})
router.get('/WaterManagementC11/case/add-note', function (req, res) {
  const ctx = waterC11CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementC11/case/add-note', ctx)
})
router.post('/WaterManagementC11/case/add-note', function (req, res) {
  const ctx = waterC11CaseOr(req, res, req.body.id)
  if (!ctx) return
  const text = String(req.body.noteText || '').trim()
  if (!text) {
    ctx.error = 'Enter a note'
    return res.render('WaterManagementC11/case/add-note', ctx)
  }
  const d = waterC11Session(req)
  const now = new Date()
  d.waterC11Notes[ctx.c.id] = [{ id: String(now.getTime()), ts: now.getTime(), display: waterC11Stamp(now), iso: now.toISOString(), reason: 'Note added', note: text, by: waterC11Author(d, ctx.c.sbi), kind: 'note' }].concat(d.waterC11Notes[ctx.c.id] || [])
  req.session.save(function () { res.redirect('/WaterManagementC11/case/notes?id=' + ctx.c.id) })
})

// ===== Water management Cleaning 1.2 (copy of 1.1 with its own 300-application data set and four more multiple-application SBIs; own routes, views, data and session keys) =====
// ============================================================
// Water management — caselist (200 cases, no paging, no assignment, three tabs).
// Search on Case ID or SBI. Cases are ranked by score (highest first, earliest
// application wins a tie); Cumulative value is the running total of Grant value down
// that ranking, so it stays fixed to each case when the table is re-sorted or
// searched. Data: data/water-management-cases.js.
// ============================================================
const waterC12CasesPath = path.join(__dirname, 'data', 'water-management-c12-cases.js')
// Three tabs over the same 200 cases (?tab=):
//   dedupe  (default) - applications on an SBI that has more than one case, grouped by
//                       SBI, no cumulative value; these open as cases (duplicate check)
//   ranking           - ranked by score with Cumulative value, the budget line and the
//                       Progress list button
//   all               - full case list, Grasslands columns (no assignment, so no Select
//                       or Assignee): ID, Business, SBI, Submitted, Value (£K), Stage, Status
// Statuses: Application received; the five decisions a caseworker can make (Withdrawn, Withdrawn as
// duplicate, Rejected, Rejected as duplicate, Returned to customer); Withdrawn can also come from the data
// file; Progressed (session, only via the bulk Progress list: it is no longer a case decision).
// The budgeting panel above the tabs is client-side (see the template).
const WATERC12_TABS = ['dedupe', 'ranking', 'all']
const WATERC12_SORT_KEYS = {
  dedupe: ['id', 'sbi', 'score', 'value', 'date', 'status'],
  ranking: ['id', 'sbi', 'score', 'value', 'cumulative', 'date'],
  all: ['id', 'business', 'sbi', 'date', 'value', 'stage', 'status']
}
const WATERC12_STATUS_TAG = { 'Application received': 'grey', 'Progressed': 'green', 'Withdrawn': 'orange', 'Withdrawn as duplicate': 'orange', 'Rejected': 'red', 'Rejected as duplicate': 'red', 'Returned to customer': 'blue' }
// Ranking order: Application received first (the only ones that count towards the cumulative value
// and can be promoted), then the rest by status, each group by score. Scores are never changed by an outcome.
const WATERC12_STATUS_ORDER = ['Application received', 'Progressed', 'Returned to customer', 'Rejected as duplicate', 'Rejected', 'Withdrawn as duplicate', 'Withdrawn']
// Cap on the total grant value claimable by one SBI across all its applications.
const WATERC12_SBI_CAP = 300000
const WATERC12_DEFAULT_BUDGET = 15000000

// The application window. Open (the start): only the 45 applications marked early: true in the data file. Closed (the
// footer link): every application, including the late one. Case and issue states carry over from open to closed; the
// one exception is in waterC12CloseWindow. res.locals.waterC12Scenario ('early' / 'current') tells the templates which
// data is showing (footer text and the saved modelling settings).
function waterC12WindowClosed (req) {
  return !!(req.session && req.session.data && req.session.data.waterC12Window === 'closed')
}
function waterC12ScenarioCases (req) {
  const cases = require(waterC12CasesPath).cases
  return waterC12WindowClosed(req) ? cases : cases.filter(function (c) { return c.early })
}
// Closing the window brings in new applications. A Completed issue that gets a new one changes to Check again,
// with the same assignee. Everything else (including the notes on the earlier cases) stays as it was.
function waterC12CloseWindow (req) {
  if (waterC12WindowClosed(req)) return
  const d = waterC12Session(req)
  const added = require(waterC12CasesPath).cases.filter(function (c) { return !c.early })
  added.forEach(function (c) {
    if (d.waterC12IssueState[c.sbi] === 'complete') d.waterC12IssueState[c.sbi] = 'recheck'
  })
  d.waterC12Window = 'closed'
}
router.use('/WaterManagementC12', function (req, res, next) {
  res.locals.waterC12Scenario = waterC12WindowClosed(req) ? 'current' : 'early'
  next()
})
// Case pages have a single Back link: to the list or SBI page the case was opened from, else All cases.
router.use('/WaterManagementC12/case', function (req, res, next) {
  const from = String(req.get('referer') || '').match(/\/WaterManagementC12\/(caselist|issue)(\?[^#]*)?$/)
  const d = (req.session && req.session.data) || {}
  if (from) d.waterC12CaseBack = from[0]
  res.locals.waterC12CaseBack = d.waterC12CaseBack || '/WaterManagementC12/caselist?tab=all'
  next()
})
router.get('/WaterManagementC12/window-closed', function (req, res) {
  waterC12CloseWindow(req)
  // Stay on the start page or a list tab.
  const from = String(req.get('referer') || '')
  const to = /\/WaterManagementC12\/start/.test(from) ? 'start' : 'caselist?tab=' + (/tab=all/.test(from) ? 'all' : (/tab=ranking/.test(from) ? 'ranking' : 'dedupe'))
  req.session.save(function () { res.redirect('/WaterManagementC12/' + to) })
})
function waterC12Maps (req) {
  const d = (req.session && req.session.data) || {}
  return { rejectedDup: d.waterC12Rejected || {}, rejected: d.waterC12Removed || {}, withdrawnDup: d.waterC12WithdrawnDup || {}, withdrawn: d.waterC12Withdrawn || {}, returned: d.waterC12Returned || {}, progressed: d.waterC12Progressed || {} }
}
function waterC12StatusOf (c, maps) {
  if (maps.rejectedDup[c.id]) return 'Rejected as duplicate'
  if (maps.rejected[c.id]) return 'Rejected'
  if (maps.returned[c.id]) return 'Returned to customer'
  if (maps.withdrawnDup[c.id]) return 'Withdrawn as duplicate'
  if (c.status === 'Withdrawn' || maps.withdrawn[c.id]) return 'Withdrawn'
  if (maps.progressed[c.id]) return 'Progressed'
  return 'Application received'
}
// Whether a ranked row belongs on Model the list: anything not withdrawn or rejected.
function waterC12InModel (r) {
  return !/^(Withdrawn|Rejected)/.test(r.status)
}
// Every case, ranked: live applications (not rejected, withdrawn or returned) first by score
// (highest first, earliest date breaks a tie), then the ones out of the running.
// Cumulative value only counts live applications. Also the score tiers the budget
// panel needs (a tier is funded only if every case at that score fits).
function waterC12Ranked (req) {
  delete require.cache[require.resolve(waterC12CasesPath)]
  delete require.cache[require.resolve(waterC12AnswersPath)]
  const answers = require(waterC12AnswersPath)
  const maps = waterC12Maps(req)
  // A late application (closedOnly) only exists once the application window has closed.
  const windowClosed = !!(req.session && req.session.data && req.session.data.waterC12Window === 'closed')
  const cases = waterC12ScenarioCases(req).filter(function (c) { return !c.closedOnly || windowClosed })
  const sbiCount = {}
  cases.forEach(function (c) { sbiCount[c.sbi] = (sbiCount[c.sbi] || 0) + 1 })
  // Capping: the applications for one SBI can only add up to the cap (cumulatively, best score
  // first, earliest date breaking a tie). Applications still in play or already progressed take
  // part, so a capped value stays put once the list is progressed. Value is kept; the capped
  // value is what ranking and cumulative value use.
  const capped = {}
  const used = {}
  cases.filter(function (c) { const s = waterC12StatusOf(c, maps); return s === 'Application received' || s === 'Progressed' })
    .sort(function (a, b) { return (b.score - a.score) || (grassDateVal(a.date) - grassDateVal(b.date)) || (a.id < b.id ? -1 : 1) })
    .forEach(function (c) {
      const room = Math.max(0, WATERC12_SBI_CAP - (used[c.sbi] || 0))
      capped[c.id] = Math.min(c.value, room)
      used[c.sbi] = (used[c.sbi] || 0) + capped[c.id]
    })
  const effValue = function (c) { return capped[c.id] === undefined ? c.value : capped[c.id] }
  const rows = cases.map(function (c) {
    const status = waterC12StatusOf(c, maps)
    const live = status === 'Application received'
    return Object.assign({}, c, {
      dateVal: grassDateVal(c.date), status: status, tag: WATERC12_STATUS_TAG[status], live: live,
      removed: status === 'Rejected' || status === 'Rejected as duplicate', multi: sbiCount[c.sbi] > 1,
      value: effValue(c), originalValue: c.value, originalDisplay: wdGbp(c.value), capped: effValue(c) !== c.value,
      valueDisplay: wdGbp(effValue(c)), valueK: (effValue(c) / 1000).toFixed(1),
      stage: status === 'Progressed' ? 'Agreement' : (live ? 'Application' : '—')
    })
  })
  rows.sort(function (a, b) { return (WATERC12_STATUS_ORDER.indexOf(a.status) - WATERC12_STATUS_ORDER.indexOf(b.status)) || (b.score - a.score) || (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1) })
  let running = 0
  const tiers = []
  rows.forEach(function (r, i) {
    r.rank = i + 1
    if (!r.live) { r.cumulative = null; r.cumulativeDisplay = '–'; return }
    running += r.value
    r.cumulative = running
    r.cumulativeDisplay = wdGbp(running)
    const t = tiers[tiers.length - 1]
    if (t && t.score === r.score) { t.count++; t.cumulative = running } else tiers.push({ score: r.score, count: 1, cumulative: running })
  })
  return { rows: rows, tiers: tiers, answers: answers }
}
// What "within the budget" means for a budget: every live application at or above the
// lowest score whose whole tier fits.
// Attrition %: the number of cases that fit the budget (whole score groups) is increased by
// the attrition % (25% -> about a quarter more cases), then rounded to the nearest whole
// score group, so the line moves down. Alternatively a pass score can be set directly, which
// gives the same result as the attrition % that reaches it (the implied attrition).
// Never a split group; never fewer cases than the budget fits; never more than 100% extra.
function waterC12MaxAttrition () { return Infinity } // any score can be used, no attrition limit
function waterC12WithinBudget (base, budget, attrition, pass, maxAttrition) {
  attrition = attrition || 0
  const tiers = base.tiers
  let k0 = 0
  while (k0 < tiers.length && tiers[k0].cumulative <= budget) k0++
  const cc = []
  tiers.reduce(function (n, t, idx) { n += t.count; cc[idx] = n; return n }, 0)
  const baseCount = k0 ? cc[k0 - 1] : 0
  let k = k0
  if ((baseCount || maxAttrition === Infinity) && pass !== null && pass !== undefined) {
    // cases at or above the pass score
    let idx = -1
    tiers.forEach(function (t, n) { if (t.score >= pass) idx = n })
    k = maxAttrition === Infinity && idx >= 0 ? idx + 1 : Math.max(k0, idx + 1)
  } else if (attrition && baseCount) {
    const target = baseCount * (1 + attrition / 100)
    let best = k0
    let bestDiff = Math.abs(baseCount - target)
    for (let t = k0; t < tiers.length; t++) {
      const diff = Math.abs(cc[t] - target)
      if (diff <= bestDiff) { best = t + 1; bestDiff = diff }
      if (cc[t] > target) break
    }
    k = best
  }
  while (k > k0 && baseCount && (cc[k - 1] / baseCount - 1) * 100 > maxAttrition) k--
  const impliedAttrition = baseCount && k ? Math.max(0, Math.round((cc[k - 1] / baseCount - 1) * 100)) : 0
  const minScore = k ? tiers[k - 1].score : null
  const within = minScore === null ? [] : base.rows.filter(function (r) { return r.live && r.score >= minScore })
  const allocated = k ? tiers[k - 1].cumulative : 0
  return {
    budget: budget, attrition: impliedAttrition, baseCount: baseCount, target: Math.round(baseCount * (1 + impliedAttrition / 100)),
    minScore: minScore, withinCount: within.length, allocated: allocated, unspent: budget - allocated,
    toProgress: within.filter(function (r) { return r.status === 'Application received' })
  }
}
function waterC12PassParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? null : n
}
function waterC12AttritionParam (v, maxAttrition) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? 0 : Math.min(maxAttrition, n)
}
function waterC12BudgetParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? WATERC12_DEFAULT_BUDGET : n
}
// Issues for Clean the list: one per SBI with more than one application. Four states: Not started; In progress (the Set to
// In progress button); Completed (Mark as completed); Check again (a new application arrived on a Completed issue).
// Contacting the customer does not change the state.
function waterC12Issues (req, base) {
  const d = (req.session && req.session.data) || {}
  const st = d.waterC12IssueState || {}
  const issueMap = {}
  base.rows.forEach(function (r) { if (r.multi) (issueMap[r.sbi] = issueMap[r.sbi] || []).push(r) })
  return Object.keys(issueMap).sort().map(function (sbi) {
    const rs = issueMap[sbi]
    // Value of the applications still open: withdrawn and rejected (incl. as duplicate) cases are left out
    const liveValue = rs.filter(function (r) { return !/^(Withdrawn|Rejected)/.test(r.status) }).reduce(function (n, r) { return n + r.originalValue }, 0)
    // e.g. '2 withdrawn, 1 rejected', shown after the number of applications
    const outNote = ['Withdrawn', 'Rejected'].map(function (word) {
      const n = rs.filter(function (r) { return r.status.indexOf(word) === 0 }).length
      return n ? n + ' ' + word.toLowerCase() : ''
    }).filter(Boolean).join(', ')
    return { sbi: sbi, business: base.answers.waterBusinessName(rs[0]), who: (d.waterC12Who || {})[sbi] || '', count: rs.length, outNote: outNote, valueDisplay: wdGbp(liveValue), lastContact: (((d.waterC12GroupNotes || {})[sbi] || []).filter(function (n) { return n.kind === 'contacted' })[0] || {}).display || '', state: st[sbi] === 'complete' ? 'done' : (st[sbi] === 'recheck' ? 'recheck' : (st[sbi] === 'open' ? 'started' : 'new')) }
  })
}
// Window closed scenario: the cleaning from the window-open state is done (duplicates rejected, issues
// owned and completed) and only the late application on SBI 613048257 is left open. Switching back to
// Window open takes the seeded work out again so that state starts with three open issues.
const WATERC12_SEED = {
  rejected: { '300245': '301489', '301085': '301489', '300348': '301305', '300819': '301483', '302002': '302001', '302003': '302004', '302008': '302007' },
  who: { '244666513': 'M Walker', '824231248': 'R Singh', '613048257': 'A Jones', '357902146': 'T Okafor', '468013579': 'M Walker', '579124680': 'R Singh', '680235791': 'A Jones' },
  state: { '244666513': 'complete', '824231248': 'complete', '613048257': 'recheck', '357902146': 'complete', '468013579': 'complete', '579124680': 'complete', '680235791': 'complete' }
}
function waterC12SeedWindow (req, state) {
  const d = waterC12Session(req)
  const cases = require(waterC12CasesPath).cases
  const idOf = function (seed) { const c = cases.filter(function (x) { return String(x.seed) === seed })[0]; return c ? c.id : null }
  if (state === 'closed' && !d.waterC12ClosedSeeded) {
    const now = new Date()
    d.waterC12ClosedSeeded = true
    Object.keys(WATERC12_SEED.rejected).forEach(function (seed) {
      const id = idOf(seed)
      if (!id || d.waterC12Removed[id]) return
      const sbi = cases.filter(function (c) { return c.id === id })[0].sbi
      const by = (d.waterC12Who || {})[sbi] || WATERC12_SEED.who[sbi] || WATERC12_USER
      const note = 'Duplicate of ' + idOf(WATERC12_SEED.rejected[seed]) + ' found while cleaning the list.'
      d.waterC12Removed[id] = { ts: now.getTime(), display: waterC12Stamp(now), iso: now.toISOString(), by: by, note: note, noteId: 'seed' + id }
      d.waterC12Notes[id] = [{ id: 'seed' + id, ts: now.getTime(), display: waterC12Stamp(now), iso: now.toISOString(), reason: 'Application rejected', note: note, by: by, kind: 'rejected' }].concat(d.waterC12Notes[id] || [])
    })
    d.waterC12Who = d.waterC12Who || {}
    Object.keys(WATERC12_SEED.who).forEach(function (sbi) { if (!d.waterC12Who[sbi]) d.waterC12Who[sbi] = WATERC12_SEED.who[sbi] })
    Object.keys(WATERC12_SEED.state).forEach(function (sbi) { if (!d.waterC12IssueState[sbi]) d.waterC12IssueState[sbi] = WATERC12_SEED.state[sbi] })
  } else if (state === 'open' && d.waterC12ClosedSeeded) {
    d.waterC12ClosedSeeded = false
    Object.keys(WATERC12_SEED.rejected).forEach(function (seed) {
      const id = idOf(seed)
      if (!id) return
      delete d.waterC12Removed[id]; delete d.waterC12Notes[id]
    })
    Object.keys(WATERC12_SEED.who).forEach(function (sbi) { delete (d.waterC12Who || {})[sbi] })
    Object.keys(WATERC12_SEED.state).forEach(function (sbi) {
      delete d.waterC12IssueState[sbi]
      delete (d.waterC12GroupNotes || {})[sbi]
      // Contact notes on the issue's cases go with its state.
      cases.filter(function (c) { return c.sbi === sbi }).forEach(function (c) {
        if ((d.waterC12Notes || {})[c.id]) d.waterC12Notes[c.id] = d.waterC12Notes[c.id].filter(function (n) { return n.kind !== 'contacted' && n.kind !== 'resolved' && n.kind !== 'issue-note' })
      })
    })
  }
}
function waterC12View (req) {
  const d = req.session && req.session.data
  if (d) delete d.waterC12Flash // opening the list means a removal banner has gone
  if (d && (req.query.window === 'open' || req.query.window === 'closed')) {
    // Closing goes through waterC12CloseWindow, so a Completed issue with a new application becomes Check again.
    if (req.query.window === 'closed') waterC12CloseWindow(req)
    d.waterC12Window = req.query.window
    req.res.locals.waterC12Scenario = req.query.window === 'closed' ? 'current' : 'early'
    waterC12SeedWindow(req, req.query.window)
  }
  const tab = WATERC12_TABS.indexOf(req.query.tab) === -1 ? 'dedupe' : req.query.tab
  const base = waterC12Ranked(req)
  let rows = base.rows.slice()
  if (tab === 'dedupe') rows = rows.filter(function (r) { return r.multi })
  // Withdrawn and rejected cases are not part of the modelled list; All cases still has every one.
  if (tab === 'ranking') rows = rows.filter(waterC12InModel)
  if (tab === 'all') rows.forEach(function (r) { r.business = base.answers.waterBusinessName(r) })
  const search = (req.query.searchWater !== undefined ? req.query.searchWater : '').toString()
  const term = search.trim().toLowerCase()
  if (term) rows = rows.filter(function (r) { return r.id.toLowerCase().indexOf(term) !== -1 || r.sbi.indexOf(term) !== -1 })
  // Default orders: ranking = the ranking itself, dedupe = grouped by SBI, all = by date, most recent first.
  const keys = WATERC12_SORT_KEYS[tab]
  const defaultSort = tab === 'ranking' ? 'rank' : (tab === 'dedupe' ? 'sbi' : 'date')
  const sort = keys.indexOf(req.query.sort) === -1 ? defaultSort : req.query.sort
  const dir = req.query.dir === 'desc' || (tab === 'all' && keys.indexOf(req.query.sort) === -1) ? 'desc' : 'asc'
  if (sort !== 'rank') {
    const f = dir === 'desc' ? -1 : 1
    const val = function (r) {
      if (sort === 'date') return r.dateVal
      if (sort === 'value') return r.originalValue
      if (sort === 'cumulative') return r.cumulative === null ? Infinity : r.cumulative
      if (sort === 'business') return String(r.business).toLowerCase()
      return r[sort]
    }
    rows.sort(function (a, b) {
      const av = val(a); const bv = val(b)
      const c = av < bv ? -1 : av > bv ? 1 : 0
      // within a group (e.g. one SBI) show the best score first
      return c * f || (b.score - a.score) || (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1)
    })
  }
  const flash = d && d.waterC12ListFlash
  if (d) delete d.waterC12ListFlash
  // The state of the application window: 'open' (inputs can change, the list cannot be progressed)
  // or 'closed' (the modelled list can be progressed). Set from the index links, then remembered.
  const windowState = (d && d.waterC12Window) || 'open'
  // SBIs where capping has occurred (the applications add up to more than the cap).
  const bySbi = {}
  base.rows.forEach(function (r) { if (r.live) (bySbi[r.sbi] = bySbi[r.sbi] || []).push(r) })
  const cappedSbis = []
  const capSeen = {}
  base.rows.forEach(function (r) {
    if (!r.capped || capSeen[r.sbi]) return
    capSeen[r.sbi] = true
    const rs = base.rows.filter(function (x) { return x.sbi === r.sbi && (x.live || x.status === 'Progressed') })
    cappedSbis.push({
      sbi: r.sbi, business: base.answers.waterBusinessName(r), count: rs.length,
      cappedCount: rs.filter(function (x) { return x.capped }).length,
      totalDisplay: wdGbp(rs.reduce(function (t, x) { return t + x.originalValue }, 0)),
      cappedTotalDisplay: wdGbp(rs.reduce(function (t, x) { return t + x.value }, 0))
    })
  })
  cappedSbis.sort(function (a, b) { return a.sbi < b.sbi ? -1 : 1 })
  // "Cleaning finished" is recorded once from Clean the list; the success banner shows once on Scoring and ranking.
  const cleaning = (d && d.waterC12CleaningFinished) || null
  const cleanFlash = !!(d && d.waterC12CleanFlash)
  if (d && tab === 'ranking') delete d.waterC12CleanFlash
  // Readiness summary inputs: scores of applications still awaiting a decision, and SBIs with more than one of them.
  const liveScores = base.rows.filter(function (r) { return r.status === 'Application received' }).map(function (r) { return r.score })
  const multiSbis = []
  Object.keys(bySbi).forEach(function (sbi) { if (bySbi[sbi].length > 1) multiSbis.push(bySbi[sbi].map(function (r) { return r.score })) })
  // SBIs with more than one application, for the "Review a single SBI" autocomplete on Clean the list.
  const sbiOptions = []
  const seenOpt = {}
  base.rows.forEach(function (r) {
    if (!r.multi || seenOpt[r.sbi]) return
    seenOpt[r.sbi] = true
    sbiOptions.push({ sbi: r.sbi, business: base.answers.waterBusinessName(r) })
  })
  sbiOptions.sort(function (x, y) { return x.sbi < y.sbi ? -1 : 1 })
  // Every SBI on the list, for the search autocomplete on Model the list.
  const allSbiOptions = []
  const seenAll = {}
  base.rows.filter(waterC12InModel).forEach(function (r) {
    if (seenAll[r.sbi]) return
    seenAll[r.sbi] = true
    allSbiOptions.push({ sbi: r.sbi, business: base.answers.waterBusinessName(r) })
  })
  allSbiOptions.sort(function (x, y) { return x.sbi < y.sbi ? -1 : 1 })
  // All cases search suggestions: every Case ID, then every SBI once.
  const caseOptions = tab !== 'all' ? [] : base.rows.map(function (r) { return { value: r.id, business: base.answers.waterBusinessName(r) } })
    .concat(base.rows.filter(function (r, n) { return base.rows.findIndex(function (x) { return x.sbi === r.sbi }) === n }).map(function (r) { return { value: r.sbi, business: base.answers.waterBusinessName(r) } }))
  const issues = waterC12Issues(req, base)
  const issuesDone = issues.filter(function (j) { return j.state === 'done' }).length
  return { caseOptions: caseOptions, issues: issues, issuesDone: issuesDone, sbiOptions: sbiOptions, cleaning: cleaning, cleanFlash: cleanFlash, liveScores: liveScores, multiSbis: multiSbis, openIssues: issues.length - issuesDone, allSbiOptions: allSbiOptions, cappedSbis: cappedSbis, windowState: windowState, cap: WATERC12_SBI_CAP, capDisplay: wdGbp(WATERC12_SBI_CAP), tab: tab, rows: rows, total: rows.length, sort: sort, dir: dir, search: search, tiers: base.tiers, defaultBudget: WATERC12_DEFAULT_BUDGET, flash: flash || null }
}
// An issue: the applications on one SBI. A Completed issue is read only, with Re-open checks.
function waterC12IssueRows (base, sbi) {
  return base.rows.filter(function (r) { return r.sbi === sbi && r.multi }).sort(function (a, b) { return (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1) })
}
// Who owns an issue: one of four caseworkers, or blank. Set from the Assign screen.
const WATERC12_WHO = ['A Jones', 'M Walker', 'R Singh', 'T Okafor']
// Assign screen (same pattern as Grasslands): tick issues on Clean the list, choose Assign, pick a caseworker.
function waterC12SelectedSbis (req) {
  const v = req.query.sbi
  return (Array.isArray(v) ? v : (v ? [v] : [])).map(String).filter(function (x) { return /^[0-9]+$/.test(x) })
}
router.get('/WaterManagementC12/issue-assign', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const ids = waterC12SelectedSbis(req)
  const picked = waterC12Issues(req, waterC12Ranked(req)).filter(function (j) { return ids.indexOf(j.sbi) !== -1 })
  const selected = picked.map(function (j) {
    return Object.assign({}, j, { removeIds: picked.filter(function (o) { return o.sbi !== j.sbi }).map(function (o) { return o.sbi }) })
  })
  if (!selected.length) return res.redirect('/WaterManagementC12/caselist?tab=dedupe&assignError=1')
  res.render('WaterManagementC12/assign', { openIssues: waterC12Issues(req, waterC12Ranked(req)).filter(function (j) { return j.state !== 'done' }).length, selected: selected, caseworkers: WATERC12_WHO, anyAssigned: selected.some(function (j) { return j.who }) })
})
router.get('/WaterManagementC12/issue-assign-confirm', function (req, res) {
  const d = req.session.data
  d.waterC12Who = d.waterC12Who || {}
  const who = String(req.query.assignee || '')
  if (WATERC12_WHO.indexOf(who) !== -1) {
    waterC12SelectedSbis(req).forEach(function (sbi) { d.waterC12Who[sbi] = who })
  }
  req.session.save(function () { res.redirect('/WaterManagementC12/caselist?tab=dedupe') })
})
// Compare every application on one SBI side by side (opens in a new tab from the issue).
router.get('/WaterManagementC12/compare', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterC12Ranked(req)
  const rows = waterC12IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementC12/caselist?tab=dedupe')
  const compare = require('./data/water-compare.js').buildCompare(rows, require(waterC12AnswersPath).waterApplication)
  res.render('WaterManagementC12/compare', { sbi: sbi, business: base.answers.waterBusinessName(rows[0]), compare: compare })
})
// Download the same comparison as a CSV: one row per question, one column per application.
router.get('/WaterManagementC12/compare.csv', function (req, res) {
  const sbi = String(req.query.sbi || '')
  const base = waterC12Ranked(req)
  const rows = waterC12IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementC12/caselist?tab=dedupe')
  const compare = require('./data/water-compare.js').buildCompare(rows, require(waterC12AnswersPath).waterApplication)
  const clean = function (v) {
    if (v === null || v === undefined) return 'Not asked'
    return String(v).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&middot;/g, '-').replace(/&nbsp;/g, ' ').replace(/&pound;/g, '£').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').trim()
  }
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Section', 'Question'].concat(compare.cases.map(function (c) { return 'Case ' + c.id })).map(q).join(',')]
  compare.sections.forEach(function (sec) {
    sec.rows.forEach(function (r) { lines.push([sec.title, r.label].concat(r.values.map(clean)).map(q).join(',')) })
  })
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="compare-sbi-' + sbi + '.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.get('/WaterManagementC12/issue', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterC12Ranked(req)
  const rows = waterC12IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementC12/caselist?tab=dedupe')
  const d = waterC12Session(req)
  // What each application is asking to build, from its application data (shown in the issue table).
  const waterApp = require(waterC12AnswersPath).waterApplication
  rows.forEach(function (r) {
    const app = waterApp(r)
    const resType = app.items.chosen.filter(function (x) { return /reservoir/i.test(x) })[0]
    r.reservoir = app.items.reservoir ? (resType || 'Reservoir') + ', ' + app.items.reservoir : ''
    r.tank = app.items.tank || ''
    r.pipework = app.items.main || ''
    r.sources = (app.waterSources || []).join(', ')
    r.loc = app.loc
  })
  // Capping issue: the open applications on this SBI (not withdrawn or rejected) add up to more than the £300K cap
  const openTotal = rows.filter(function (r) { return !/^(Withdrawn|Rejected)/.test(r.status) }).reduce(function (n, r) { return n + r.originalValue }, 0)
  res.render('WaterManagementC12/issue', { view: { tiers: base.tiers, defaultBudget: WATERC12_DEFAULT_BUDGET }, openIssues: waterC12Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, capping: openTotal > WATERC12_SBI_CAP, openTotalDisplay: wdGbp(openTotal), capDisplay: wdGbp(WATERC12_SBI_CAP), sbi: sbi, business: base.answers.waterBusinessName(rows[0]), started: d.waterC12IssueState[sbi] === 'open', rows: rows, complete: d.waterC12IssueState[sbi] === 'complete', recheck: d.waterC12IssueState[sbi] === 'recheck', groupNotes: (d.waterC12GroupNotes || {})[sbi] || [], who: (d.waterC12Who || {})[sbi] || '' })
})
// Set to In progress: Not started -> In progress. Only then are Contact customer and Mark as completed offered.
router.post('/WaterManagementC12/issue-start', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterC12Session(req)
  const state = d.waterC12IssueState[sbi]
  if (waterC12IssueRows(waterC12Ranked(req), sbi).length && state !== 'complete' && state !== 'recheck') d.waterC12IssueState[sbi] = 'open'
  req.session.save(function () { res.redirect('/WaterManagementC12/issue?sbi=' + encodeURIComponent(sbi)) })
})
// An issue the customer can be contacted about: In progress or Check again.
function waterC12CanContact (d, sbi) { return /^(open|recheck)$/.test(d.waterC12IssueState[sbi] || '') }
// Contact customer: the caseworker has already written to the customer in the CRM. A page asks for the CRM case ID
// (mandatory) and a note (optional). Confirm adds them to the issue's Group notes (the status does not change) and adds them as a case note to
// every case on the SBI. The note itself is not shown on the issue screens.
function waterC12RenderContact (req, res, sbi, extra) {
  const base = waterC12Ranked(req)
  const rows = waterC12IssueRows(base, sbi)
  res.render('WaterManagementC12/issue-contact', Object.assign({ caseIds: rows.map(function (r) { return r.id }).join(', ') }, { openIssues: waterC12Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, sbi: sbi, business: base.answers.waterBusinessName(rows[0]), count: rows.length, capDisplay: wdGbp(WATERC12_SBI_CAP), crmId: '', contactNote: '', error: '' }, extra || {}))
}
router.get('/WaterManagementC12/issue-contact', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const d = waterC12Session(req)
  if (!waterC12IssueRows(waterC12Ranked(req), sbi).length) return res.redirect('/WaterManagementC12/caselist?tab=dedupe')
  if (!waterC12CanContact(d, sbi)) return res.redirect('/WaterManagementC12/issue?sbi=' + encodeURIComponent(sbi))
  waterC12RenderContact(req, res, sbi)
})
router.post('/WaterManagementC12/issue-contact', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterC12Session(req)
  const rows = waterC12IssueRows(waterC12Ranked(req), sbi)
  const back = '/WaterManagementC12/issue?sbi=' + encodeURIComponent(sbi)
  if (!rows.length || !waterC12CanContact(d, sbi)) return res.redirect(back)
  const crmId = String(req.body.crmId || '').trim().slice(0, 40)
  const contactNote = String(req.body.contactNote || '').replace(/\r\n/g, '\n').trim()
  if (!crmId) return waterC12RenderContact(req, res, sbi, { contactNote: contactNote, error: 'Enter the CRM case ID' })
  const now = new Date()
  const rec = { id: String(now.getTime()), ts: now.getTime(), display: waterC12Stamp(now), iso: now.toISOString(), reason: 'Customer contacted', note: 'CRM case ID: ' + crmId + (contactNote ? '\n\n' + contactNote : ''), by: waterC12Author(d, sbi), kind: 'contacted' }
  rows.forEach(function (row) { d.waterC12Notes[row.id] = [Object.assign({}, rec)].concat(d.waterC12Notes[row.id] || []) })
  d.waterC12GroupNotes[sbi] = [Object.assign({}, rec)].concat(d.waterC12GroupNotes[sbi] || [])
  req.session.save(function () { res.redirect(back) })
})
// Add note: a note on the issue (In progress or Check again) without contacting the customer. No CRM case ID.
function waterC12RenderNote (req, res, sbi, error) {
  const base = waterC12Ranked(req)
  const rows = waterC12IssueRows(base, sbi)
  res.render('WaterManagementC12/issue-note', { openIssues: waterC12Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, sbi: sbi, business: base.answers.waterBusinessName(rows[0]), count: rows.length, error: error || '' })
}
router.get('/WaterManagementC12/issue-note', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const d = waterC12Session(req)
  if (!waterC12IssueRows(waterC12Ranked(req), sbi).length) return res.redirect('/WaterManagementC12/caselist?tab=dedupe')
  if (!waterC12CanContact(d, sbi)) return res.redirect('/WaterManagementC12/issue?sbi=' + encodeURIComponent(sbi))
  waterC12RenderNote(req, res, sbi)
})
router.post('/WaterManagementC12/issue-note', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterC12Session(req)
  const rows = waterC12IssueRows(waterC12Ranked(req), sbi)
  const back = '/WaterManagementC12/issue?sbi=' + encodeURIComponent(sbi)
  if (!rows.length || !waterC12CanContact(d, sbi)) return res.redirect(back)
  const text = String(req.body.issueNote || '').trim()
  if (!text) return waterC12RenderNote(req, res, sbi, 'Enter a note')
  const now = new Date()
  const rec = { id: String(now.getTime()), ts: now.getTime(), display: waterC12Stamp(now), iso: now.toISOString(), reason: 'Note added', note: text, by: waterC12Author(d, sbi), kind: 'issue-note' }
  rows.forEach(function (row) { d.waterC12Notes[row.id] = [Object.assign({}, rec)].concat(d.waterC12Notes[row.id] || []) })
  d.waterC12GroupNotes[sbi] = [Object.assign({}, rec)].concat(d.waterC12GroupNotes[sbi] || [])
  req.session.save(function () { res.redirect(back) })
})
// Completed: always asks first, whatever state the issue is in.
router.get('/WaterManagementC12/issue-complete', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterC12Ranked(req)
  const rows = waterC12IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementC12/caselist?tab=dedupe')
  const d = waterC12Session(req)
  if (d.waterC12IssueState[sbi] === 'complete') return res.redirect('/WaterManagementC12/issue?sbi=' + sbi)
  res.render('WaterManagementC12/issue-complete', { openIssues: waterC12Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, sbi: sbi, business: base.answers.waterBusinessName(rows[0]), count: rows.length })
})
router.post('/WaterManagementC12/issue-complete', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterC12Session(req)
  const rows = waterC12IssueRows(waterC12Ranked(req), sbi)
  if (rows.length && d.waterC12IssueState[sbi] !== 'complete') {
    d.waterC12IssueState[sbi] = 'complete'
    // The note is optional: nothing is recorded without one.
    const text = String(req.body.resolveNote || '').replace(/\r\n/g, '\n').trim()
    if (text) {
      const now = new Date()
      const rec = { id: String(now.getTime()), ts: now.getTime(), display: waterC12Stamp(now), iso: now.toISOString(), reason: 'Marked as completed', note: text, by: waterC12Author(d, sbi), kind: 'resolved' }
      rows.forEach(function (row) { d.waterC12Notes[row.id] = [Object.assign({}, rec)].concat(d.waterC12Notes[row.id] || []) })
      d.waterC12GroupNotes[sbi] = [Object.assign({}, rec)].concat(d.waterC12GroupNotes[sbi] || [])
    }
  }
  req.session.save(function () { res.redirect('/WaterManagementC12/caselist?tab=dedupe') })
})
// Start page for the Water grant: budget stats and bar, the number of cleaning issues, a link to the tabbed page.
router.get('/WaterManagementC12/start', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const view = waterC12View(req)
  const counts = { new: 0, started: 0, done: 0, recheck: 0 }
  view.issues.forEach(function (j) { counts[j.state] = (counts[j.state] || 0) + 1 })
  res.render('WaterManagementC12/start', { view: view, counts: counts })
})
router.get('/WaterManagementC12/caselist', function (req, res) {
  res.set('Cache-Control', 'no-store')
  res.render('WaterManagementC12/caselist', { view: waterC12View(req), assignError: req.query.assignError === '1' })
})

// Progress list: moves every application currently within the budget (the budget the
// caseworker has set on the page) to Progressed. Confirmation page first.
// Download the modelled list as a CSV: every case in ranking order with the budget line the page is
// showing (budget, attrition and pass score come from the page, as they do for Progress list).
router.get('/WaterManagementC12/ranking.csv', function (req, res) {
  const base = waterC12Ranked(req)
  const plan = waterC12WithinBudget(base, waterC12BudgetParam(req.query.budget), waterC12AttritionParam(req.query.attrition, waterC12MaxAttrition()), waterC12PassParam(req.query.pass), waterC12MaxAttrition())
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Rank', 'Case ID', 'SBI', 'Score (%)', 'Grant value', 'Capped value', 'Cumulative value', 'Date', 'Status', 'Within the budget line'].map(q).join(',')]
  base.rows.filter(waterC12InModel).forEach(function (r) {
    const inLine = r.live && plan.minScore !== null && r.score >= plan.minScore
    lines.push([r.rank, r.id, r.sbi, r.score, r.originalValue, r.capped ? r.value : '', r.cumulative === null ? '' : r.cumulative, r.date, r.status, r.live ? (inLine ? 'Yes' : 'No') : ''].map(q).join(','))
  })
  lines.push('')
  lines.push([q('Total budget'), q(plan.budget), q('Allocated'), q(plan.allocated), q('Minimum score'), q(plan.minScore === null ? '' : plan.minScore)].join(','))
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="scoring-and-ranking.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.get('/WaterManagementC12/progress-list', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const plan = waterC12WithinBudget(waterC12Ranked(req), waterC12BudgetParam(req.query.budget), waterC12AttritionParam(req.query.attrition, waterC12MaxAttrition()), waterC12PassParam(req.query.pass), waterC12MaxAttrition())
  const issues = waterC12Issues(req, waterC12Ranked(req))
  const open = issues.filter(function (j) { return j.state !== 'done' })
  res.render('WaterManagementC12/progress-list', { openIssues: open.length, totalIssues: issues.length, plan: plan, budgetDisplay: wdGbp(plan.budget), allocatedDisplay: wdGbp(plan.allocated), unspentDisplay: wdGbp(Math.abs(plan.unspent)) })
})
// CSV of the applications the confirmation page is about to progress (same budget, attrition, pass and minimum score).
router.get('/WaterManagementC12/progress-list.csv', function (req, res) {
  const base = waterC12Ranked(req)
  const plan = waterC12WithinBudget(base, waterC12BudgetParam(req.query.budget), waterC12AttritionParam(req.query.attrition, waterC12MaxAttrition()), waterC12PassParam(req.query.pass), waterC12MaxAttrition())
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Rank', 'Case ID', 'SBI', 'Business', 'Score (%)', 'Value (GBP)', 'Capped value (GBP)', 'Cumulative value (GBP)', 'Date', 'Reservoir', 'Water storage tank', 'Distribution main', 'Total item cost (GBP)', 'Items'].join(',')]
  plan.toProgress.forEach(function (r) {
    const it = base.answers.waterApplication(r).items
    lines.push([r.rank, r.id, r.sbi, q(base.answers.waterBusinessName(r)), r.score, r.originalValue, r.capped ? r.value : '', r.cumulative, q(r.date), q(it.reservoir || ''), q(it.tank || ''), q(it.main || ''), it.rawTotal, q((it.lines || []).join(';\n'))].join(','))
  })
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="applications-to-progress.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.post('/WaterManagementC12/progress-list', function (req, res) {
  const plan = waterC12WithinBudget(waterC12Ranked(req), waterC12BudgetParam(req.body.budget), waterC12AttritionParam(req.body.attrition, waterC12MaxAttrition()), waterC12PassParam(req.body.pass), waterC12MaxAttrition())
  const d = waterC12Session(req)
  d.waterC12Progressed = d.waterC12Progressed || {}
  const now = new Date()
  plan.toProgress.forEach(function (r) {
    d.waterC12Progressed[r.id] = { ts: now.getTime(), display: waterC12Stamp(now), iso: now.toISOString(), by: waterC12Author(d, r.sbi), budget: plan.budget, attrition: plan.attrition }
  })
  d.waterC12ListFlash = { count: plan.toProgress.length, budget: wdGbp(plan.budget), attrition: plan.attrition, minScore: plan.minScore }
  // Save before redirecting (the kit writes session files after the redirect goes out).
  req.session.save(function () { res.redirect('/WaterManagementC12/caselist?tab=ranking') })
})

// Application page for a case on the list (one accordion section per application
// question). All the made-up answers and scores come from
// data/water-management-answers.js, which also drives the caselist Score column.
const waterC12AnswersPath = path.join(__dirname, 'data', 'water-management-c12-answers.js')
// Old standalone application URL: every application is a case now, so open its tab.
router.get('/WaterManagementC12/application', function (req, res) {
  res.redirect('/WaterManagementC12/case/application?id=' + encodeURIComponent(req.query.id || ''))
})

// ============================================================
// Water management CASES (every one of the 200 applications).
// A case has Tasks / Application / Timeline / Notes, in the Grasslands order.
//   Tasks: a task list with ONE task, "Check for duplication" (decision: No duplicate ->
//   status Complete, Duplicate -> red Duplicate tag), then an Outcome with three options -
//   Remove application, Withdraw application, Progress application. An outcome does not
//   need the task to be done first (it can be done offline). Picking one reveals its
//   mandatory note on this Tasks screen; Continue opens a confirmation page showing the
//   note, and Confirm records it. An outcome is final: the case reloads as "Case removed / withdrawn /
//   progressed" with a success banner (shown once).
// Kept in the session:
//   data.waterC12Dup[id]       = { decision: 'duplicate' | 'no-duplicate', ts, display, iso, by }
//   data.waterC12Removed[id]   = outcome record  -> status Rejected
//   data.waterC12Rejected[id]  = outcome record  -> status Rejected as duplicate
//   data.waterC12WithdrawnDup[id] -> Withdrawn as duplicate;  data.waterC12Returned[id] -> Returned to customer
//   data.waterC12Withdrawn[id] = outcome record  -> status Withdrawn
//   data.waterC12Progressed[id]= outcome record (or a bulk record from Progress list, no note)
//   data.waterC12Notes[id]     = [ { id, ts, display, iso, reason, note, by, kind } ]  newest first
// outcome record = { ts, display, iso, by, note, noteId }
// ============================================================
const WATERC12_USER = 'A Jones'
const WATERC12_OUTCOMES = {
  withdraw: {
    store: 'waterC12Withdrawn', kind: 'withdrawn', menu: 'Withdraw application', menuHint: 'The applicant has withdrawn it. Takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to withdraw this application?',
    bullets: ['mark it as withdrawn', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for withdrawing this application.',
    button: 'Confirm withdrawal', error: 'Enter a note explaining why this application is being withdrawn',
    reason: 'Application withdrawn', title: 'Case withdrawn', done: 'withdrawn',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Withdrawn'
  },
  withdrawdup: {
    store: 'waterC12WithdrawnDup', kind: 'withdrawn-duplicate', menu: 'Withdraw as duplicate', menuHint: 'The applicant has withdrawn it because it is a duplicate. Takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to withdraw this application as a duplicate?',
    bullets: ['mark it as withdrawn as a duplicate', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for withdrawing this application as a duplicate.',
    button: 'Confirm withdrawal', error: 'Enter a note explaining why this application is being withdrawn as a duplicate',
    reason: 'Application withdrawn as a duplicate', title: 'Case withdrawn as a duplicate', done: 'withdrawn as a duplicate',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Withdrawn'
  },
  reject: {
    store: 'waterC12Removed', kind: 'rejected', menu: 'Reject application', menuHint: 'Rejects it, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to reject this application?',
    bullets: ['reject the application', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for rejecting this application.',
    button: 'Confirm rejection', error: 'Enter a note explaining why you are rejecting this application',
    reason: 'Application rejected', title: 'Case rejected', done: 'rejected',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Rejected'
  },
  rejectdup: {
    store: 'waterC12Rejected', kind: 'rejected-duplicate', menu: 'Reject as duplicate', menuHint: 'Rejects it as a duplicate, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to reject this application as a duplicate?',
    bullets: ['reject it as a duplicate', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for rejecting this application as a duplicate.',
    button: 'Confirm rejection', error: 'Enter a note explaining why you are rejecting this application as a duplicate',
    reason: 'Application rejected as a duplicate', title: 'Case rejected as a duplicate', done: 'rejected as a duplicate',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Rejected'
  },
  return: {
    store: 'waterC12Returned', kind: 'returned', menu: 'Return to customer', menuHint: 'Sends it back to the customer, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to return this application to the customer?',
    bullets: ['return the application to the customer', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for returning this application to the customer.',
    button: 'Confirm return', error: 'Enter a note explaining why you are returning this application to the customer',
    reason: 'Application returned to customer', title: 'Case returned to customer', done: 'returned to the customer',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Returned'
  },
  // Not a decision a caseworker can make: only used to describe a case moved on by the bulk Progress list.
  progress: { store: 'waterC12Progressed', kind: 'progressed', title: 'Case progressed', done: 'progressed', after: 'It has moved to the next stage.', summary: 'Progressed' }
}
// The decisions offered on a case, in the order shown.
const WATERC12_MENU = ['withdraw', 'reject', 'return']
// Who a note or decision is recorded against: the person the SBI's issue is assigned to, otherwise the signed-in user.
function waterC12Author (d, sbi) {
  return (d.waterC12Who || {})[sbi] || WATERC12_USER
}
function waterC12Stamp (d) {
  const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  let h = d.getHours()
  const ap = h >= 12 ? 'pm' : 'am'
  h = h % 12 || 12
  return d.getDate() + ' ' + m[d.getMonth()] + ' ' + d.getFullYear() + ' at ' + h + ':' + String(d.getMinutes()).padStart(2, '0') + ap
}
function waterC12Session (req) {
  const d = req.session.data
  d.waterC12Rejected = d.waterC12Rejected || {}
  d.waterC12Capped = d.waterC12Capped || {}
  d.waterC12IssueState = d.waterC12IssueState || {}
  d.waterC12Removed = d.waterC12Removed || {}
  d.waterC12WithdrawnDup = d.waterC12WithdrawnDup || {}
  d.waterC12Returned = d.waterC12Returned || {}
  d.waterC12Withdrawn = d.waterC12Withdrawn || {}
  d.waterC12Progressed = d.waterC12Progressed || {}
  d.waterC12Notes = d.waterC12Notes || {}
  d.waterC12GroupNotes = d.waterC12GroupNotes || {} // customer contacts and resolve notes by SBI, newest first
  return d
}
// Context for a case page (any of the 200 applications), or null for an unknown ID.
function waterC12CaseCtx (req, id) {
  delete require.cache[require.resolve(waterC12CasesPath)]
  delete require.cache[require.resolve(waterC12AnswersPath)]
  const answers = require(waterC12AnswersPath)
  const cases = waterC12ScenarioCases(req)
  const c = cases.find(function (x) { return x.id === id })
  if (!c) return null
  const d = waterC12Session(req)
  const maps = waterC12Maps(req)
  const windowClosed = d.waterC12Window === 'closed'
  const others = cases.filter(function (x) { return x.sbi === c.sbi && (!x.closedOnly || windowClosed) }).map(function (x) {
    const st = waterC12StatusOf(x, maps)
    // likely: the same score and grant value as this case (from the data, so it does not
    // change when a case is removed and shows as 0%)
    return { id: x.id, isThis: x.id === id, status: st, tag: WATERC12_STATUS_TAG[st] }
  })
  const caseStatus = waterC12StatusOf(c, maps)
  // The one outcome record this case has, if any (a bulk Progress list record has no note).
  let outcome = null
  const typeOf = { 'Rejected as duplicate': 'rejectdup', 'Rejected': 'reject', 'Returned to customer': 'return', 'Withdrawn as duplicate': 'withdrawdup', 'Progressed': 'progress' }
  if (typeOf[caseStatus]) outcome = Object.assign({ type: typeOf[caseStatus] }, d[WATERC12_OUTCOMES[typeOf[caseStatus]].store][id])
  else if (caseStatus === 'Withdrawn' && d.waterC12Withdrawn[id]) outcome = Object.assign({ type: 'withdraw' }, d.waterC12Withdrawn[id])
  if (outcome && outcome.budget) outcome.budgetDisplay = wdGbp(outcome.budget)
  return {
    c: c, profile: answers.waterProfileFor(c), others: others, caseStatus: caseStatus,
    final: caseStatus !== 'Application received', outcome: outcome,
    seededWithdrawn: caseStatus === 'Withdrawn' && !d.waterC12Withdrawn[id],
    notes: d.waterC12Notes[id] || []
  }
}
function waterC12CaseOr (req, res, id) {
  res.set('Cache-Control', 'no-store')
  const ctx = waterC12CaseCtx(req, id)
  if (!ctx) res.redirect('/WaterManagementC12/caselist')
  return ctx
}
function waterC12GoTasks (res, id, extra) { res.redirect('/WaterManagementC12/case/tasks?id=' + id + (extra || '')) }

router.get('/WaterManagementC12/case/tasks', function (req, res) {
  const ctx = waterC12CaseOr(req, res, req.query.id)
  if (!ctx) return
  waterC12RenderTasks(req, res, ctx)
})
function waterC12RenderTasks (req, res, ctx, extra) {
  const d = waterC12Session(req)
  // The success banner belongs to the redirect straight after an outcome: show it once,
  // then clear the flag (and the page is no-store so Back never replays it).
  ctx.justDone = d.waterC12Flash === ctx.c.id
  delete d.waterC12Flash
  ctx.outcomeError = req.query.error === 'outcome'
  ctx.outcomes = WATERC12_OUTCOMES
  ctx.menu = WATERC12_MENU
  ctx.formType = ''      // the outcome picked when the form is shown again with an error
  ctx.formNotes = {}     // the notes typed so far, by outcome
  ctx.noteError = ''     // the outcome whose note is missing
  Object.assign(ctx, extra || {})
  res.render('WaterManagementC12/case/tasks', ctx)
}

// ----- the three outcomes -----
// 1. On Tasks the caseworker picks an outcome; each option reveals its note field (the
//    note is mandatory). 2. A confirmation page shows what will happen and the note.
//    3. Confirm records it. The chosen outcome + note wait in data.waterC12Pending[id].
router.post('/WaterManagementC12/case/outcome-choose', function (req, res) {
  const ctx = waterC12CaseOr(req, res, req.body.id)
  if (!ctx) return
  if (ctx.final) return waterC12GoTasks(res, ctx.c.id)
  const notes = {}
  WATERC12_MENU.forEach(function (k) { notes[k] = req.body['note-' + k] || '' })
  const type = req.body.type
  if (WATERC12_MENU.indexOf(type) === -1) return waterC12RenderTasks(req, res, ctx, { outcomeError: true, formNotes: notes })
  const text = String(notes[type]).trim()
  if (!text) return waterC12RenderTasks(req, res, ctx, { formType: type, formNotes: notes, noteError: type })
  const d = waterC12Session(req)
  d.waterC12Pending = d.waterC12Pending || {}
  d.waterC12Pending[ctx.c.id] = { type: type, note: text }
  req.session.save(function () { res.redirect('/WaterManagementC12/case/outcome?id=' + ctx.c.id) })
})
router.get('/WaterManagementC12/case/outcome', function (req, res) {
  const ctx = waterC12CaseOr(req, res, req.query.id)
  if (!ctx) return
  const pending = (waterC12Session(req).waterC12Pending || {})[ctx.c.id]
  if (ctx.final || !pending) return waterC12GoTasks(res, ctx.c.id)
  ctx.type = pending.type
  ctx.o = WATERC12_OUTCOMES[pending.type]
  ctx.note = pending.note
  res.render('WaterManagementC12/case/outcome', ctx)
})
router.post('/WaterManagementC12/case/outcome', function (req, res) {
  const ctx = waterC12CaseOr(req, res, req.body.id)
  if (!ctx) return
  const d = waterC12Session(req)
  const pending = (d.waterC12Pending || {})[ctx.c.id]
  if (ctx.final || !pending) return waterC12GoTasks(res, ctx.c.id)
  const o = WATERC12_OUTCOMES[pending.type]
  const now = new Date()
  const noteId = String(now.getTime())
  const rec = { ts: now.getTime(), display: waterC12Stamp(now), iso: now.toISOString(), by: waterC12Author(d, ctx.c.sbi), note: pending.note, noteId: noteId }
  d[o.store][ctx.c.id] = rec
  d.waterC12Notes[ctx.c.id] = [{ id: noteId, ts: rec.ts, display: rec.display, iso: rec.iso, reason: o.reason, note: pending.note, by: waterC12Author(d, ctx.c.sbi), kind: o.kind }].concat(d.waterC12Notes[ctx.c.id] || [])
  delete d.waterC12Pending[ctx.c.id]
  d.waterC12Flash = ctx.c.id
  // The kit keeps sessions in files and writes them AFTER the redirect headers have
  // gone out, so the next request could arrive before the outcome is stored. Save
  // first, then redirect.
  req.session.save(function () { waterC12GoTasks(res, ctx.c.id) })
})
router.get('/WaterManagementC12/case/remove', function (req, res) {
  waterC12GoTasks(res, encodeURIComponent(req.query.id || ''))
})


// ----- the other tabs -----
router.get('/WaterManagementC12/case/application', function (req, res) {
  const ctx = waterC12CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementC12/case/application', Object.assign(ctx, require(waterC12AnswersPath).waterApplication(ctx.c)))
})
router.get('/WaterManagementC12/case/timeline', function (req, res) {
  const ctx = waterC12CaseOr(req, res, req.query.id)
  if (!ctx) return
  const c = ctx.c
  // Application received: the case's date at a made-up working-hours time.
  const h = ((c.seed * 2654435761) >>> 0) >>> 9
  const recv = new Date(grassDateVal(c.date))
  recv.setHours(8 + h % 9, (h >>> 4) % 60)
  const titles = { capped: 'Capped value set', 'rejected-duplicate': 'Application rejected as a duplicate', rejected: 'Application rejected', 'withdrawn-duplicate': 'Application withdrawn as a duplicate', returned: 'Application returned to customer', withdrawn: 'Application withdrawn', progressed: 'Application progressed', note: 'Note added', contacted: 'Customer contacted', resolved: 'Marked as completed' }
  const events = ctx.notes.map(function (n) {
    return { title: titles[n.kind] || 'Note added', by: n.by, ts: n.ts, display: n.display, iso: n.iso, noteId: n.id }
  })
  // Progressed in bulk by Progress list (no note).
  if (ctx.outcome && ctx.outcome.type === 'progress' && !ctx.outcome.noteId) {
    events.push({ title: 'Application progressed', by: ctx.outcome.by, ts: ctx.outcome.ts, display: ctx.outcome.display, iso: ctx.outcome.iso })
  }
  if (ctx.seededWithdrawn) {
    // Withdrawn by the applicant a few days after it was received (made up from the ID).
    const w = new Date(recv.getTime() + (3 + (h >>> 3) % 20) * 86400000)
    w.setHours(9 + (h >>> 7) % 8, (h >>> 11) % 60)
    events.push({ title: 'Application withdrawn', by: 'the applicant', ts: w.getTime(), display: waterC12Stamp(w), iso: w.toISOString() })
  }
  events.push({ title: 'Application received', by: 'the applicant', ts: recv.getTime(), display: waterC12Stamp(recv), iso: recv.toISOString() })
  events.sort(function (a, b) { return b.ts - a.ts })
  ctx.events = events
  res.render('WaterManagementC12/case/timeline', ctx)
})
router.get('/WaterManagementC12/case/notes', function (req, res) {
  const ctx = waterC12CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementC12/case/notes', ctx)
})
router.get('/WaterManagementC12/case/add-note', function (req, res) {
  const ctx = waterC12CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementC12/case/add-note', ctx)
})
router.post('/WaterManagementC12/case/add-note', function (req, res) {
  const ctx = waterC12CaseOr(req, res, req.body.id)
  if (!ctx) return
  const text = String(req.body.noteText || '').trim()
  if (!text) {
    ctx.error = 'Enter a note'
    return res.render('WaterManagementC12/case/add-note', ctx)
  }
  const d = waterC12Session(req)
  const now = new Date()
  d.waterC12Notes[ctx.c.id] = [{ id: String(now.getTime()), ts: now.getTime(), display: waterC12Stamp(now), iso: now.toISOString(), reason: 'Note added', note: text, by: waterC12Author(d, ctx.c.sbi), kind: 'note' }].concat(d.waterC12Notes[ctx.c.id] || [])
  req.session.save(function () { res.redirect('/WaterManagementC12/case/notes?id=' + ctx.c.id) })
})

// ===== Water management Cleaning 1.3 (copy of 1.2 with attrition calculated on value and spend reported at 0% attrition; own routes, views, data and session keys) =====
// ============================================================
// Water management — caselist (200 cases, no paging, no assignment, three tabs).
// Search on Case ID or SBI. Cases are ranked by score (highest first, earliest
// application wins a tie); Cumulative value is the running total of Grant value down
// that ranking, so it stays fixed to each case when the table is re-sorted or
// searched. Data: data/water-management-cases.js.
// ============================================================
const waterC13CasesPath = path.join(__dirname, 'data', 'water-management-c13-cases.js')
// Three tabs over the same 200 cases (?tab=):
//   dedupe  (default) - applications on an SBI that has more than one case, grouped by
//                       SBI, no cumulative value; these open as cases (duplicate check)
//   ranking           - ranked by score with Cumulative value, the budget line and the
//                       Progress list button
//   all               - full case list, Grasslands columns (no assignment, so no Select
//                       or Assignee): ID, Business, SBI, Submitted, Value (£K), Stage, Status
// Statuses: Application received; the five decisions a caseworker can make (Withdrawn, Withdrawn as
// duplicate, Rejected, Rejected as duplicate, Returned to customer); Withdrawn can also come from the data
// file; Progressed (session, only via the bulk Progress list: it is no longer a case decision).
// The budgeting panel above the tabs is client-side (see the template).
const WATERC13_TABS = ['dedupe', 'ranking', 'all']
const WATERC13_SORT_KEYS = {
  dedupe: ['id', 'sbi', 'score', 'value', 'date', 'status'],
  ranking: ['id', 'sbi', 'score', 'value', 'cumulative', 'date'],
  all: ['id', 'business', 'sbi', 'date', 'value', 'stage', 'status']
}
const WATERC13_STATUS_TAG = { 'Application received': 'grey', 'Progressed': 'green', 'Withdrawn': 'orange', 'Withdrawn as duplicate': 'orange', 'Rejected': 'red', 'Rejected as duplicate': 'red', 'Returned to customer': 'blue' }
// Ranking order: Application received first (the only ones that count towards the cumulative value
// and can be promoted), then the rest by status, each group by score. Scores are never changed by an outcome.
const WATERC13_STATUS_ORDER = ['Application received', 'Progressed', 'Returned to customer', 'Rejected as duplicate', 'Rejected', 'Withdrawn as duplicate', 'Withdrawn']
// Cap on the total grant value claimable by one SBI across all its applications.
const WATERC13_SBI_CAP = 300000
const WATERC13_DEFAULT_BUDGET = 15000000

// The application window. Open (the start): only the 45 applications marked early: true in the data file. Closed (the
// footer link): every application, including the late one. Case and issue states carry over from open to closed; the
// one exception is in waterC13CloseWindow. res.locals.waterC13Scenario ('early' / 'current') tells the templates which
// data is showing (footer text and the saved modelling settings).
function waterC13WindowClosed (req) {
  return !!(req.session && req.session.data && req.session.data.waterC13Window === 'closed')
}
function waterC13ScenarioCases (req) {
  const cases = require(waterC13CasesPath).cases
  return waterC13WindowClosed(req) ? cases : cases.filter(function (c) { return c.early })
}
// Closing the window brings in new applications. A Completed issue that gets a new one changes to Check again,
// with the same assignee. Everything else (including the notes on the earlier cases) stays as it was.
function waterC13CloseWindow (req) {
  if (waterC13WindowClosed(req)) return
  const d = waterC13Session(req)
  const added = require(waterC13CasesPath).cases.filter(function (c) { return !c.early })
  added.forEach(function (c) {
    if (d.waterC13IssueState[c.sbi] === 'complete') d.waterC13IssueState[c.sbi] = 'recheck'
  })
  d.waterC13Window = 'closed'
}
router.use('/WaterManagementC13', function (req, res, next) {
  res.locals.waterC13Scenario = waterC13WindowClosed(req) ? 'current' : 'early'
  next()
})
// Case pages have a single Back link: to the list or SBI page the case was opened from, else All cases.
router.use('/WaterManagementC13/case', function (req, res, next) {
  const from = String(req.get('referer') || '').match(/\/WaterManagementC13\/(caselist|issue)(\?[^#]*)?$/)
  const d = (req.session && req.session.data) || {}
  if (from) d.waterC13CaseBack = from[0]
  res.locals.waterC13CaseBack = d.waterC13CaseBack || '/WaterManagementC13/caselist?tab=all'
  next()
})
router.get('/WaterManagementC13/window-closed', function (req, res) {
  waterC13CloseWindow(req)
  // Stay on the start page or a list tab.
  const from = String(req.get('referer') || '')
  const to = /\/WaterManagementC13\/start/.test(from) ? 'start' : 'caselist?tab=' + (/tab=all/.test(from) ? 'all' : (/tab=ranking/.test(from) ? 'ranking' : 'dedupe'))
  req.session.save(function () { res.redirect('/WaterManagementC13/' + to) })
})
function waterC13Maps (req) {
  const d = (req.session && req.session.data) || {}
  return { rejectedDup: d.waterC13Rejected || {}, rejected: d.waterC13Removed || {}, withdrawnDup: d.waterC13WithdrawnDup || {}, withdrawn: d.waterC13Withdrawn || {}, returned: d.waterC13Returned || {}, progressed: d.waterC13Progressed || {} }
}
function waterC13StatusOf (c, maps) {
  if (maps.rejectedDup[c.id]) return 'Rejected as duplicate'
  if (maps.rejected[c.id]) return 'Rejected'
  if (maps.returned[c.id]) return 'Returned to customer'
  if (maps.withdrawnDup[c.id]) return 'Withdrawn as duplicate'
  if (c.status === 'Withdrawn' || maps.withdrawn[c.id]) return 'Withdrawn'
  if (maps.progressed[c.id]) return 'Progressed'
  return 'Application received'
}
// Whether a ranked row belongs on Model the list: anything not withdrawn or rejected.
function waterC13InModel (r) {
  return !/^(Withdrawn|Rejected)/.test(r.status)
}
// Every case, ranked: live applications (not rejected, withdrawn or returned) first by score
// (highest first, earliest date breaks a tie), then the ones out of the running.
// Cumulative value only counts live applications. Also the score tiers the budget
// panel needs (a tier is funded only if every case at that score fits).
function waterC13Ranked (req) {
  delete require.cache[require.resolve(waterC13CasesPath)]
  delete require.cache[require.resolve(waterC13AnswersPath)]
  const answers = require(waterC13AnswersPath)
  const maps = waterC13Maps(req)
  // A late application (closedOnly) only exists once the application window has closed.
  const windowClosed = !!(req.session && req.session.data && req.session.data.waterC13Window === 'closed')
  const cases = waterC13ScenarioCases(req).filter(function (c) { return !c.closedOnly || windowClosed })
  const sbiCount = {}
  cases.forEach(function (c) { sbiCount[c.sbi] = (sbiCount[c.sbi] || 0) + 1 })
  // Capping: the applications for one SBI can only add up to the cap (cumulatively, best score
  // first, earliest date breaking a tie). Applications still in play or already progressed take
  // part, so a capped value stays put once the list is progressed. Value is kept; the capped
  // value is what ranking and cumulative value use.
  const capped = {}
  const used = {}
  cases.filter(function (c) { const s = waterC13StatusOf(c, maps); return s === 'Application received' || s === 'Progressed' })
    .sort(function (a, b) { return (b.score - a.score) || (grassDateVal(a.date) - grassDateVal(b.date)) || (a.id < b.id ? -1 : 1) })
    .forEach(function (c) {
      const room = Math.max(0, WATERC13_SBI_CAP - (used[c.sbi] || 0))
      capped[c.id] = Math.min(c.value, room)
      used[c.sbi] = (used[c.sbi] || 0) + capped[c.id]
    })
  const effValue = function (c) { return capped[c.id] === undefined ? c.value : capped[c.id] }
  const rows = cases.map(function (c) {
    const status = waterC13StatusOf(c, maps)
    const live = status === 'Application received'
    return Object.assign({}, c, {
      dateVal: grassDateVal(c.date), status: status, tag: WATERC13_STATUS_TAG[status], live: live,
      removed: status === 'Rejected' || status === 'Rejected as duplicate', multi: sbiCount[c.sbi] > 1,
      value: effValue(c), originalValue: c.value, originalDisplay: wdGbp(c.value), capped: effValue(c) !== c.value,
      valueDisplay: wdGbp(effValue(c)), valueK: (effValue(c) / 1000).toFixed(1),
      stage: status === 'Progressed' ? 'Agreement' : (live ? 'Application' : '—')
    })
  })
  rows.sort(function (a, b) { return (WATERC13_STATUS_ORDER.indexOf(a.status) - WATERC13_STATUS_ORDER.indexOf(b.status)) || (b.score - a.score) || (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1) })
  let running = 0
  const tiers = []
  rows.forEach(function (r, i) {
    r.rank = i + 1
    if (!r.live) { r.cumulative = null; r.cumulativeDisplay = '–'; return }
    running += r.value
    r.cumulative = running
    r.cumulativeDisplay = wdGbp(running)
    const t = tiers[tiers.length - 1]
    if (t && t.score === r.score) { t.count++; t.cumulative = running } else tiers.push({ score: r.score, count: 1, cumulative: running })
  })
  return { rows: rows, tiers: tiers, answers: answers }
}
// What "within the budget" means for a budget: every live application at or above the
// lowest score whose whole tier fits.
// Attrition % (by value): the budget is divided by (1 - attrition) to give the value to invite, which is
// rounded to the nearest whole score group, so the line moves down (30% on £15m -> about £21.4m). Alternatively
// a pass score can be set directly, which gives the same result as the attrition % that reaches it (the implied
// attrition: 1 - budget / invited value).
// Never a split group; never fewer cases than the budget fits; never more than 100% extra.
function waterC13MaxAttrition () { return Infinity } // any score can be used, no attrition limit
function waterC13WithinBudget (base, budget, attrition, pass, maxAttrition) {
  attrition = attrition || 0
  const tiers = base.tiers
  let k0 = 0
  while (k0 < tiers.length && tiers[k0].cumulative <= budget) k0++
  const cc = []
  tiers.reduce(function (n, t, idx) { n += t.count; cc[idx] = n; return n }, 0)
  const baseCount = k0 ? cc[k0 - 1] : 0
  let k = k0
  if ((baseCount || maxAttrition === Infinity) && pass !== null && pass !== undefined) {
    // cases at or above the pass score
    let idx = -1
    tiers.forEach(function (t, n) { if (t.score >= pass) idx = n })
    k = maxAttrition === Infinity && idx >= 0 ? idx + 1 : Math.max(k0, idx + 1)
  } else if (attrition) {
    // By value: the value to invite is the budget divided by (1 - attrition); the score group
    // whose cumulative value is nearest to it is used (a tie goes to the higher score).
    if (attrition >= 100) k = tiers.length
    else if (tiers.length) {
      const target = budget / (1 - attrition / 100)
      let best = Math.max(0, k0 - 1)
      for (let t = best + 1; t < tiers.length; t++) {
        if (Math.abs(tiers[t].cumulative - target) < Math.abs(tiers[best].cumulative - target)) best = t
      }
      k = best + 1
    }
  }
  while (k > k0 && baseCount && (cc[k - 1] / baseCount - 1) * 100 > maxAttrition) k--
  const impliedAttrition = k && tiers[k - 1].cumulative > budget ? Math.round((1 - budget / tiers[k - 1].cumulative) * 100) : 0
  const minScore = k ? tiers[k - 1].score : null
  const within = minScore === null ? [] : base.rows.filter(function (r) { return r.live && r.score >= minScore })
  const allocated = k ? tiers[k - 1].cumulative : 0
  return {
    budget: budget, attrition: impliedAttrition, baseCount: baseCount,
    minScore: minScore, withinCount: within.length, allocated: allocated, unspent: budget - allocated,
    toProgress: within.filter(function (r) { return r.status === 'Application received' })
  }
}
function waterC13PassParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? null : n
}
function waterC13AttritionParam (v, maxAttrition) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? 0 : Math.min(maxAttrition, n)
}
function waterC13BudgetParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? WATERC13_DEFAULT_BUDGET : n
}
// Issues for Clean the list: one per SBI with more than one application. Four states: Not started; In progress (the Set to
// In progress button); Completed (Mark as completed); Check again (a new application arrived on a Completed issue).
// Contacting the customer does not change the state.
function waterC13Issues (req, base) {
  const d = (req.session && req.session.data) || {}
  const st = d.waterC13IssueState || {}
  const issueMap = {}
  base.rows.forEach(function (r) { if (r.multi) (issueMap[r.sbi] = issueMap[r.sbi] || []).push(r) })
  return Object.keys(issueMap).sort().map(function (sbi) {
    const rs = issueMap[sbi]
    // Value of the applications still open: withdrawn and rejected (incl. as duplicate) cases are left out
    const liveValue = rs.filter(function (r) { return !/^(Withdrawn|Rejected)/.test(r.status) }).reduce(function (n, r) { return n + r.originalValue }, 0)
    // e.g. '2 withdrawn, 1 rejected', shown after the number of applications
    const outNote = ['Withdrawn', 'Rejected'].map(function (word) {
      const n = rs.filter(function (r) { return r.status.indexOf(word) === 0 }).length
      return n ? n + ' ' + word.toLowerCase() : ''
    }).filter(Boolean).join(', ')
    return { sbi: sbi, business: base.answers.waterBusinessName(rs[0]), who: (d.waterC13Who || {})[sbi] || '', count: rs.length, outNote: outNote, valueDisplay: wdGbp(liveValue), lastContact: (((d.waterC13GroupNotes || {})[sbi] || []).filter(function (n) { return n.kind === 'contacted' })[0] || {}).display || '', state: st[sbi] === 'complete' ? 'done' : (st[sbi] === 'recheck' ? 'recheck' : (st[sbi] === 'open' ? 'started' : 'new')) }
  })
}
// Window closed scenario: the cleaning from the window-open state is done (duplicates rejected, issues
// owned and completed) and only the late application on SBI 613048257 is left open. Switching back to
// Window open takes the seeded work out again so that state starts with three open issues.
const WATERC13_SEED = {
  rejected: { '300245': '301489', '301085': '301489', '300348': '301305', '300819': '301483', '302002': '302001', '302003': '302004', '302008': '302007' },
  who: { '244666513': 'M Walker', '824231248': 'R Singh', '613048257': 'A Jones', '357902146': 'T Okafor', '468013579': 'M Walker', '579124680': 'R Singh', '680235791': 'A Jones' },
  state: { '244666513': 'complete', '824231248': 'complete', '613048257': 'recheck', '357902146': 'complete', '468013579': 'complete', '579124680': 'complete', '680235791': 'complete' }
}
function waterC13SeedWindow (req, state) {
  const d = waterC13Session(req)
  const cases = require(waterC13CasesPath).cases
  const idOf = function (seed) { const c = cases.filter(function (x) { return String(x.seed) === seed })[0]; return c ? c.id : null }
  if (state === 'closed' && !d.waterC13ClosedSeeded) {
    const now = new Date()
    d.waterC13ClosedSeeded = true
    Object.keys(WATERC13_SEED.rejected).forEach(function (seed) {
      const id = idOf(seed)
      if (!id || d.waterC13Removed[id]) return
      const sbi = cases.filter(function (c) { return c.id === id })[0].sbi
      const by = (d.waterC13Who || {})[sbi] || WATERC13_SEED.who[sbi] || WATERC13_USER
      const note = 'Duplicate of ' + idOf(WATERC13_SEED.rejected[seed]) + ' found while cleaning the list.'
      d.waterC13Removed[id] = { ts: now.getTime(), display: waterC13Stamp(now), iso: now.toISOString(), by: by, note: note, noteId: 'seed' + id }
      d.waterC13Notes[id] = [{ id: 'seed' + id, ts: now.getTime(), display: waterC13Stamp(now), iso: now.toISOString(), reason: 'Application rejected', note: note, by: by, kind: 'rejected' }].concat(d.waterC13Notes[id] || [])
    })
    d.waterC13Who = d.waterC13Who || {}
    Object.keys(WATERC13_SEED.who).forEach(function (sbi) { if (!d.waterC13Who[sbi]) d.waterC13Who[sbi] = WATERC13_SEED.who[sbi] })
    Object.keys(WATERC13_SEED.state).forEach(function (sbi) { if (!d.waterC13IssueState[sbi]) d.waterC13IssueState[sbi] = WATERC13_SEED.state[sbi] })
  } else if (state === 'open' && d.waterC13ClosedSeeded) {
    d.waterC13ClosedSeeded = false
    Object.keys(WATERC13_SEED.rejected).forEach(function (seed) {
      const id = idOf(seed)
      if (!id) return
      delete d.waterC13Removed[id]; delete d.waterC13Notes[id]
    })
    Object.keys(WATERC13_SEED.who).forEach(function (sbi) { delete (d.waterC13Who || {})[sbi] })
    Object.keys(WATERC13_SEED.state).forEach(function (sbi) {
      delete d.waterC13IssueState[sbi]
      delete (d.waterC13GroupNotes || {})[sbi]
      // Contact notes on the issue's cases go with its state.
      cases.filter(function (c) { return c.sbi === sbi }).forEach(function (c) {
        if ((d.waterC13Notes || {})[c.id]) d.waterC13Notes[c.id] = d.waterC13Notes[c.id].filter(function (n) { return n.kind !== 'contacted' && n.kind !== 'resolved' && n.kind !== 'issue-note' })
      })
    })
  }
}
function waterC13View (req) {
  const d = req.session && req.session.data
  if (d) delete d.waterC13Flash // opening the list means a removal banner has gone
  if (d && (req.query.window === 'open' || req.query.window === 'closed')) {
    // Closing goes through waterC13CloseWindow, so a Completed issue with a new application becomes Check again.
    if (req.query.window === 'closed') waterC13CloseWindow(req)
    d.waterC13Window = req.query.window
    req.res.locals.waterC13Scenario = req.query.window === 'closed' ? 'current' : 'early'
    waterC13SeedWindow(req, req.query.window)
  }
  const tab = WATERC13_TABS.indexOf(req.query.tab) === -1 ? 'dedupe' : req.query.tab
  const base = waterC13Ranked(req)
  let rows = base.rows.slice()
  if (tab === 'dedupe') rows = rows.filter(function (r) { return r.multi })
  // Withdrawn and rejected cases are not part of the modelled list; All cases still has every one.
  if (tab === 'ranking') rows = rows.filter(waterC13InModel)
  if (tab === 'all') rows.forEach(function (r) { r.business = base.answers.waterBusinessName(r) })
  const search = (req.query.searchWater !== undefined ? req.query.searchWater : '').toString()
  const term = search.trim().toLowerCase()
  if (term) rows = rows.filter(function (r) { return r.id.toLowerCase().indexOf(term) !== -1 || r.sbi.indexOf(term) !== -1 })
  // Default orders: ranking = the ranking itself, dedupe = grouped by SBI, all = by date, most recent first.
  const keys = WATERC13_SORT_KEYS[tab]
  const defaultSort = tab === 'ranking' ? 'rank' : (tab === 'dedupe' ? 'sbi' : 'date')
  const sort = keys.indexOf(req.query.sort) === -1 ? defaultSort : req.query.sort
  const dir = req.query.dir === 'desc' || (tab === 'all' && keys.indexOf(req.query.sort) === -1) ? 'desc' : 'asc'
  if (sort !== 'rank') {
    const f = dir === 'desc' ? -1 : 1
    const val = function (r) {
      if (sort === 'date') return r.dateVal
      if (sort === 'value') return r.originalValue
      if (sort === 'cumulative') return r.cumulative === null ? Infinity : r.cumulative
      if (sort === 'business') return String(r.business).toLowerCase()
      return r[sort]
    }
    rows.sort(function (a, b) {
      const av = val(a); const bv = val(b)
      const c = av < bv ? -1 : av > bv ? 1 : 0
      // within a group (e.g. one SBI) show the best score first
      return c * f || (b.score - a.score) || (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1)
    })
  }
  const flash = d && d.waterC13ListFlash
  if (d) delete d.waterC13ListFlash
  // The state of the application window: 'open' (inputs can change, the list cannot be progressed)
  // or 'closed' (the modelled list can be progressed). Set from the index links, then remembered.
  const windowState = (d && d.waterC13Window) || 'open'
  // SBIs where capping has occurred (the applications add up to more than the cap).
  const bySbi = {}
  base.rows.forEach(function (r) { if (r.live) (bySbi[r.sbi] = bySbi[r.sbi] || []).push(r) })
  const cappedSbis = []
  const capSeen = {}
  base.rows.forEach(function (r) {
    if (!r.capped || capSeen[r.sbi]) return
    capSeen[r.sbi] = true
    const rs = base.rows.filter(function (x) { return x.sbi === r.sbi && (x.live || x.status === 'Progressed') })
    cappedSbis.push({
      sbi: r.sbi, business: base.answers.waterBusinessName(r), count: rs.length,
      cappedCount: rs.filter(function (x) { return x.capped }).length,
      totalDisplay: wdGbp(rs.reduce(function (t, x) { return t + x.originalValue }, 0)),
      cappedTotalDisplay: wdGbp(rs.reduce(function (t, x) { return t + x.value }, 0))
    })
  })
  cappedSbis.sort(function (a, b) { return a.sbi < b.sbi ? -1 : 1 })
  // "Cleaning finished" is recorded once from Clean the list; the success banner shows once on Scoring and ranking.
  const cleaning = (d && d.waterC13CleaningFinished) || null
  const cleanFlash = !!(d && d.waterC13CleanFlash)
  if (d && tab === 'ranking') delete d.waterC13CleanFlash
  // Readiness summary inputs: scores of applications still awaiting a decision, and SBIs with more than one of them.
  const liveScores = base.rows.filter(function (r) { return r.status === 'Application received' }).map(function (r) { return r.score })
  const multiSbis = []
  Object.keys(bySbi).forEach(function (sbi) { if (bySbi[sbi].length > 1) multiSbis.push(bySbi[sbi].map(function (r) { return r.score })) })
  // SBIs with more than one application, for the "Review a single SBI" autocomplete on Clean the list.
  const sbiOptions = []
  const seenOpt = {}
  base.rows.forEach(function (r) {
    if (!r.multi || seenOpt[r.sbi]) return
    seenOpt[r.sbi] = true
    sbiOptions.push({ sbi: r.sbi, business: base.answers.waterBusinessName(r) })
  })
  sbiOptions.sort(function (x, y) { return x.sbi < y.sbi ? -1 : 1 })
  // Every SBI on the list, for the search autocomplete on Model the list.
  const allSbiOptions = []
  const seenAll = {}
  base.rows.filter(waterC13InModel).forEach(function (r) {
    if (seenAll[r.sbi]) return
    seenAll[r.sbi] = true
    allSbiOptions.push({ sbi: r.sbi, business: base.answers.waterBusinessName(r) })
  })
  allSbiOptions.sort(function (x, y) { return x.sbi < y.sbi ? -1 : 1 })
  // All cases search suggestions: every Case ID, then every SBI once.
  const caseOptions = tab !== 'all' ? [] : base.rows.map(function (r) { return { value: r.id, business: base.answers.waterBusinessName(r) } })
    .concat(base.rows.filter(function (r, n) { return base.rows.findIndex(function (x) { return x.sbi === r.sbi }) === n }).map(function (r) { return { value: r.sbi, business: base.answers.waterBusinessName(r) } }))
  const issues = waterC13Issues(req, base)
  const issuesDone = issues.filter(function (j) { return j.state === 'done' }).length
  return { caseOptions: caseOptions, issues: issues, issuesDone: issuesDone, sbiOptions: sbiOptions, cleaning: cleaning, cleanFlash: cleanFlash, liveScores: liveScores, multiSbis: multiSbis, openIssues: issues.length - issuesDone, allSbiOptions: allSbiOptions, cappedSbis: cappedSbis, windowState: windowState, cap: WATERC13_SBI_CAP, capDisplay: wdGbp(WATERC13_SBI_CAP), tab: tab, rows: rows, total: rows.length, sort: sort, dir: dir, search: search, tiers: base.tiers, defaultBudget: WATERC13_DEFAULT_BUDGET, flash: flash || null }
}
// An issue: the applications on one SBI. A Completed issue is read only, with Re-open checks.
function waterC13IssueRows (base, sbi) {
  return base.rows.filter(function (r) { return r.sbi === sbi && r.multi }).sort(function (a, b) { return (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1) })
}
// Who owns an issue: one of four caseworkers, or blank. Set from the Assign screen.
const WATERC13_WHO = ['A Jones', 'M Walker', 'R Singh', 'T Okafor']
// Assign screen (same pattern as Grasslands): tick issues on Clean the list, choose Assign, pick a caseworker.
function waterC13SelectedSbis (req) {
  const v = req.query.sbi
  return (Array.isArray(v) ? v : (v ? [v] : [])).map(String).filter(function (x) { return /^[0-9]+$/.test(x) })
}
router.get('/WaterManagementC13/issue-assign', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const ids = waterC13SelectedSbis(req)
  const picked = waterC13Issues(req, waterC13Ranked(req)).filter(function (j) { return ids.indexOf(j.sbi) !== -1 })
  const selected = picked.map(function (j) {
    return Object.assign({}, j, { removeIds: picked.filter(function (o) { return o.sbi !== j.sbi }).map(function (o) { return o.sbi }) })
  })
  if (!selected.length) return res.redirect('/WaterManagementC13/caselist?tab=dedupe&assignError=1')
  res.render('WaterManagementC13/assign', { openIssues: waterC13Issues(req, waterC13Ranked(req)).filter(function (j) { return j.state !== 'done' }).length, selected: selected, caseworkers: WATERC13_WHO, anyAssigned: selected.some(function (j) { return j.who }) })
})
router.get('/WaterManagementC13/issue-assign-confirm', function (req, res) {
  const d = req.session.data
  d.waterC13Who = d.waterC13Who || {}
  const who = String(req.query.assignee || '')
  if (WATERC13_WHO.indexOf(who) !== -1) {
    waterC13SelectedSbis(req).forEach(function (sbi) { d.waterC13Who[sbi] = who })
  }
  req.session.save(function () { res.redirect('/WaterManagementC13/caselist?tab=dedupe') })
})
// Compare every application on one SBI side by side (opens in a new tab from the issue).
router.get('/WaterManagementC13/compare', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterC13Ranked(req)
  const rows = waterC13IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementC13/caselist?tab=dedupe')
  const compare = require('./data/water-compare.js').buildCompare(rows, require(waterC13AnswersPath).waterApplication)
  res.render('WaterManagementC13/compare', { sbi: sbi, business: base.answers.waterBusinessName(rows[0]), compare: compare })
})
// Download the same comparison as a CSV: one row per question, one column per application.
router.get('/WaterManagementC13/compare.csv', function (req, res) {
  const sbi = String(req.query.sbi || '')
  const base = waterC13Ranked(req)
  const rows = waterC13IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementC13/caselist?tab=dedupe')
  const compare = require('./data/water-compare.js').buildCompare(rows, require(waterC13AnswersPath).waterApplication)
  const clean = function (v) {
    if (v === null || v === undefined) return 'Not asked'
    return String(v).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&middot;/g, '-').replace(/&nbsp;/g, ' ').replace(/&pound;/g, '£').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').trim()
  }
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Section', 'Question'].concat(compare.cases.map(function (c) { return 'Case ' + c.id })).map(q).join(',')]
  compare.sections.forEach(function (sec) {
    sec.rows.forEach(function (r) { lines.push([sec.title, r.label].concat(r.values.map(clean)).map(q).join(',')) })
  })
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="compare-sbi-' + sbi + '.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.get('/WaterManagementC13/issue', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterC13Ranked(req)
  const rows = waterC13IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementC13/caselist?tab=dedupe')
  const d = waterC13Session(req)
  // What each application is asking to build, from its application data (shown in the issue table).
  const waterApp = require(waterC13AnswersPath).waterApplication
  rows.forEach(function (r) {
    const app = waterApp(r)
    const resType = app.items.chosen.filter(function (x) { return /reservoir/i.test(x) })[0]
    r.reservoir = app.items.reservoir ? (resType || 'Reservoir') + ', ' + app.items.reservoir : ''
    r.tank = app.items.tank || ''
    r.pipework = app.items.main || ''
    r.sources = (app.waterSources || []).join(', ')
    r.loc = app.loc
  })
  // Capping issue: the open applications on this SBI (not withdrawn or rejected) add up to more than the £300K cap
  const openTotal = rows.filter(function (r) { return !/^(Withdrawn|Rejected)/.test(r.status) }).reduce(function (n, r) { return n + r.originalValue }, 0)
  res.render('WaterManagementC13/issue', { view: { tiers: base.tiers, defaultBudget: WATERC13_DEFAULT_BUDGET }, openIssues: waterC13Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, capping: openTotal > WATERC13_SBI_CAP, openTotalDisplay: wdGbp(openTotal), capDisplay: wdGbp(WATERC13_SBI_CAP), sbi: sbi, business: base.answers.waterBusinessName(rows[0]), started: d.waterC13IssueState[sbi] === 'open', rows: rows, complete: d.waterC13IssueState[sbi] === 'complete', recheck: d.waterC13IssueState[sbi] === 'recheck', groupNotes: (d.waterC13GroupNotes || {})[sbi] || [], who: (d.waterC13Who || {})[sbi] || '' })
})
// Set to In progress: Not started -> In progress. Only then are Contact customer and Mark as completed offered.
router.post('/WaterManagementC13/issue-start', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterC13Session(req)
  const state = d.waterC13IssueState[sbi]
  if (waterC13IssueRows(waterC13Ranked(req), sbi).length && state !== 'complete' && state !== 'recheck') d.waterC13IssueState[sbi] = 'open'
  req.session.save(function () { res.redirect('/WaterManagementC13/issue?sbi=' + encodeURIComponent(sbi)) })
})
// An issue the customer can be contacted about: In progress or Check again.
function waterC13CanContact (d, sbi) { return /^(open|recheck)$/.test(d.waterC13IssueState[sbi] || '') }
// Contact customer: the caseworker has already written to the customer in the CRM. A page asks for the CRM case ID
// (mandatory) and a note (optional). Confirm adds them to the issue's Group notes (the status does not change) and adds them as a case note to
// every case on the SBI. The note itself is not shown on the issue screens.
function waterC13RenderContact (req, res, sbi, extra) {
  const base = waterC13Ranked(req)
  const rows = waterC13IssueRows(base, sbi)
  res.render('WaterManagementC13/issue-contact', Object.assign({ caseIds: rows.map(function (r) { return r.id }).join(', ') }, { openIssues: waterC13Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, sbi: sbi, business: base.answers.waterBusinessName(rows[0]), count: rows.length, capDisplay: wdGbp(WATERC13_SBI_CAP), crmId: '', contactNote: '', error: '' }, extra || {}))
}
router.get('/WaterManagementC13/issue-contact', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const d = waterC13Session(req)
  if (!waterC13IssueRows(waterC13Ranked(req), sbi).length) return res.redirect('/WaterManagementC13/caselist?tab=dedupe')
  if (!waterC13CanContact(d, sbi)) return res.redirect('/WaterManagementC13/issue?sbi=' + encodeURIComponent(sbi))
  waterC13RenderContact(req, res, sbi)
})
router.post('/WaterManagementC13/issue-contact', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterC13Session(req)
  const rows = waterC13IssueRows(waterC13Ranked(req), sbi)
  const back = '/WaterManagementC13/issue?sbi=' + encodeURIComponent(sbi)
  if (!rows.length || !waterC13CanContact(d, sbi)) return res.redirect(back)
  const crmId = String(req.body.crmId || '').trim().slice(0, 40)
  const contactNote = String(req.body.contactNote || '').replace(/\r\n/g, '\n').trim()
  if (!crmId) return waterC13RenderContact(req, res, sbi, { contactNote: contactNote, error: 'Enter the CRM case ID' })
  const now = new Date()
  const rec = { id: String(now.getTime()), ts: now.getTime(), display: waterC13Stamp(now), iso: now.toISOString(), reason: 'Customer contacted', note: 'CRM case ID: ' + crmId + (contactNote ? '\n\n' + contactNote : ''), by: waterC13Author(d, sbi), kind: 'contacted' }
  rows.forEach(function (row) { d.waterC13Notes[row.id] = [Object.assign({}, rec)].concat(d.waterC13Notes[row.id] || []) })
  d.waterC13GroupNotes[sbi] = [Object.assign({}, rec)].concat(d.waterC13GroupNotes[sbi] || [])
  req.session.save(function () { res.redirect(back) })
})
// Add note: a note on the issue (In progress or Check again) without contacting the customer. No CRM case ID.
function waterC13RenderNote (req, res, sbi, error) {
  const base = waterC13Ranked(req)
  const rows = waterC13IssueRows(base, sbi)
  res.render('WaterManagementC13/issue-note', { openIssues: waterC13Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, sbi: sbi, business: base.answers.waterBusinessName(rows[0]), count: rows.length, error: error || '' })
}
router.get('/WaterManagementC13/issue-note', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const d = waterC13Session(req)
  if (!waterC13IssueRows(waterC13Ranked(req), sbi).length) return res.redirect('/WaterManagementC13/caselist?tab=dedupe')
  if (!waterC13CanContact(d, sbi)) return res.redirect('/WaterManagementC13/issue?sbi=' + encodeURIComponent(sbi))
  waterC13RenderNote(req, res, sbi)
})
router.post('/WaterManagementC13/issue-note', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterC13Session(req)
  const rows = waterC13IssueRows(waterC13Ranked(req), sbi)
  const back = '/WaterManagementC13/issue?sbi=' + encodeURIComponent(sbi)
  if (!rows.length || !waterC13CanContact(d, sbi)) return res.redirect(back)
  const text = String(req.body.issueNote || '').trim()
  if (!text) return waterC13RenderNote(req, res, sbi, 'Enter a note')
  const now = new Date()
  const rec = { id: String(now.getTime()), ts: now.getTime(), display: waterC13Stamp(now), iso: now.toISOString(), reason: 'Note added', note: text, by: waterC13Author(d, sbi), kind: 'issue-note' }
  rows.forEach(function (row) { d.waterC13Notes[row.id] = [Object.assign({}, rec)].concat(d.waterC13Notes[row.id] || []) })
  d.waterC13GroupNotes[sbi] = [Object.assign({}, rec)].concat(d.waterC13GroupNotes[sbi] || [])
  req.session.save(function () { res.redirect(back) })
})
// Completed: always asks first, whatever state the issue is in.
router.get('/WaterManagementC13/issue-complete', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterC13Ranked(req)
  const rows = waterC13IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementC13/caselist?tab=dedupe')
  const d = waterC13Session(req)
  if (d.waterC13IssueState[sbi] === 'complete') return res.redirect('/WaterManagementC13/issue?sbi=' + sbi)
  res.render('WaterManagementC13/issue-complete', { openIssues: waterC13Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, sbi: sbi, business: base.answers.waterBusinessName(rows[0]), count: rows.length })
})
router.post('/WaterManagementC13/issue-complete', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterC13Session(req)
  const rows = waterC13IssueRows(waterC13Ranked(req), sbi)
  if (rows.length && d.waterC13IssueState[sbi] !== 'complete') {
    d.waterC13IssueState[sbi] = 'complete'
    // The note is optional: nothing is recorded without one.
    const text = String(req.body.resolveNote || '').replace(/\r\n/g, '\n').trim()
    if (text) {
      const now = new Date()
      const rec = { id: String(now.getTime()), ts: now.getTime(), display: waterC13Stamp(now), iso: now.toISOString(), reason: 'Marked as completed', note: text, by: waterC13Author(d, sbi), kind: 'resolved' }
      rows.forEach(function (row) { d.waterC13Notes[row.id] = [Object.assign({}, rec)].concat(d.waterC13Notes[row.id] || []) })
      d.waterC13GroupNotes[sbi] = [Object.assign({}, rec)].concat(d.waterC13GroupNotes[sbi] || [])
    }
  }
  req.session.save(function () { res.redirect('/WaterManagementC13/caselist?tab=dedupe') })
})
// Start page for the Water grant: budget stats and bar, the number of cleaning issues, a link to the tabbed page.
router.get('/WaterManagementC13/start', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const view = waterC13View(req)
  const counts = { new: 0, started: 0, done: 0, recheck: 0 }
  view.issues.forEach(function (j) { counts[j.state] = (counts[j.state] || 0) + 1 })
  res.render('WaterManagementC13/start', { view: view, counts: counts })
})
router.get('/WaterManagementC13/caselist', function (req, res) {
  res.set('Cache-Control', 'no-store')
  res.render('WaterManagementC13/caselist', { view: waterC13View(req), assignError: req.query.assignError === '1' })
})

// Progress list: moves every application currently within the budget (the budget the
// caseworker has set on the page) to Progressed. Confirmation page first.
// Download the modelled list as a CSV: every case in ranking order with the budget line the page is
// showing (budget, attrition and pass score come from the page, as they do for Progress list).
router.get('/WaterManagementC13/ranking.csv', function (req, res) {
  const base = waterC13Ranked(req)
  const plan = waterC13WithinBudget(base, waterC13BudgetParam(req.query.budget), waterC13AttritionParam(req.query.attrition, waterC13MaxAttrition()), waterC13PassParam(req.query.pass), waterC13MaxAttrition())
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Rank', 'Case ID', 'SBI', 'Score (%)', 'Grant value', 'Capped value', 'Cumulative value', 'Date', 'Status', 'Within the budget line'].map(q).join(',')]
  base.rows.filter(waterC13InModel).forEach(function (r) {
    const inLine = r.live && plan.minScore !== null && r.score >= plan.minScore
    lines.push([r.rank, r.id, r.sbi, r.score, r.originalValue, r.capped ? r.value : '', r.cumulative === null ? '' : r.cumulative, r.date, r.status, r.live ? (inLine ? 'Yes' : 'No') : ''].map(q).join(','))
  })
  lines.push('')
  lines.push([q('Total budget'), q(plan.budget), q('Allocated'), q(plan.allocated), q('Minimum score'), q(plan.minScore === null ? '' : plan.minScore)].join(','))
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="scoring-and-ranking.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.get('/WaterManagementC13/progress-list', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const plan = waterC13WithinBudget(waterC13Ranked(req), waterC13BudgetParam(req.query.budget), waterC13AttritionParam(req.query.attrition, waterC13MaxAttrition()), waterC13PassParam(req.query.pass), waterC13MaxAttrition())
  const issues = waterC13Issues(req, waterC13Ranked(req))
  const open = issues.filter(function (j) { return j.state !== 'done' })
  res.render('WaterManagementC13/progress-list', { openIssues: open.length, totalIssues: issues.length, plan: plan, budgetDisplay: wdGbp(plan.budget), allocatedDisplay: wdGbp(plan.allocated), unspentDisplay: wdGbp(Math.abs(plan.unspent)) })
})
// CSV of the applications the confirmation page is about to progress (same budget, attrition, pass and minimum score).
router.get('/WaterManagementC13/progress-list.csv', function (req, res) {
  const base = waterC13Ranked(req)
  const plan = waterC13WithinBudget(base, waterC13BudgetParam(req.query.budget), waterC13AttritionParam(req.query.attrition, waterC13MaxAttrition()), waterC13PassParam(req.query.pass), waterC13MaxAttrition())
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Rank', 'Case ID', 'SBI', 'Business', 'Score (%)', 'Value (GBP)', 'Capped value (GBP)', 'Cumulative value (GBP)', 'Date', 'Reservoir', 'Water storage tank', 'Distribution main', 'Total item cost (GBP)', 'Items'].join(',')]
  plan.toProgress.forEach(function (r) {
    const it = base.answers.waterApplication(r).items
    lines.push([r.rank, r.id, r.sbi, q(base.answers.waterBusinessName(r)), r.score, r.originalValue, r.capped ? r.value : '', r.cumulative, q(r.date), q(it.reservoir || ''), q(it.tank || ''), q(it.main || ''), it.rawTotal, q((it.lines || []).join(';\n'))].join(','))
  })
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="applications-to-progress.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.post('/WaterManagementC13/progress-list', function (req, res) {
  const plan = waterC13WithinBudget(waterC13Ranked(req), waterC13BudgetParam(req.body.budget), waterC13AttritionParam(req.body.attrition, waterC13MaxAttrition()), waterC13PassParam(req.body.pass), waterC13MaxAttrition())
  const d = waterC13Session(req)
  d.waterC13Progressed = d.waterC13Progressed || {}
  const now = new Date()
  plan.toProgress.forEach(function (r) {
    d.waterC13Progressed[r.id] = { ts: now.getTime(), display: waterC13Stamp(now), iso: now.toISOString(), by: waterC13Author(d, r.sbi), budget: plan.budget, attrition: plan.attrition }
  })
  d.waterC13ListFlash = { count: plan.toProgress.length, budget: wdGbp(plan.budget), attrition: plan.attrition, minScore: plan.minScore }
  // Save before redirecting (the kit writes session files after the redirect goes out).
  req.session.save(function () { res.redirect('/WaterManagementC13/caselist?tab=ranking') })
})

// Application page for a case on the list (one accordion section per application
// question). All the made-up answers and scores come from
// data/water-management-answers.js, which also drives the caselist Score column.
const waterC13AnswersPath = path.join(__dirname, 'data', 'water-management-c13-answers.js')
// Old standalone application URL: every application is a case now, so open its tab.
router.get('/WaterManagementC13/application', function (req, res) {
  res.redirect('/WaterManagementC13/case/application?id=' + encodeURIComponent(req.query.id || ''))
})

// ============================================================
// Water management CASES (every one of the 200 applications).
// A case has Tasks / Application / Timeline / Notes, in the Grasslands order.
//   Tasks: a task list with ONE task, "Check for duplication" (decision: No duplicate ->
//   status Complete, Duplicate -> red Duplicate tag), then an Outcome with three options -
//   Remove application, Withdraw application, Progress application. An outcome does not
//   need the task to be done first (it can be done offline). Picking one reveals its
//   mandatory note on this Tasks screen; Continue opens a confirmation page showing the
//   note, and Confirm records it. An outcome is final: the case reloads as "Case removed / withdrawn /
//   progressed" with a success banner (shown once).
// Kept in the session:
//   data.waterC13Dup[id]       = { decision: 'duplicate' | 'no-duplicate', ts, display, iso, by }
//   data.waterC13Removed[id]   = outcome record  -> status Rejected
//   data.waterC13Rejected[id]  = outcome record  -> status Rejected as duplicate
//   data.waterC13WithdrawnDup[id] -> Withdrawn as duplicate;  data.waterC13Returned[id] -> Returned to customer
//   data.waterC13Withdrawn[id] = outcome record  -> status Withdrawn
//   data.waterC13Progressed[id]= outcome record (or a bulk record from Progress list, no note)
//   data.waterC13Notes[id]     = [ { id, ts, display, iso, reason, note, by, kind } ]  newest first
// outcome record = { ts, display, iso, by, note, noteId }
// ============================================================
const WATERC13_USER = 'A Jones'
const WATERC13_OUTCOMES = {
  withdraw: {
    store: 'waterC13Withdrawn', kind: 'withdrawn', menu: 'Withdraw application', menuHint: 'The applicant has withdrawn it. Takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to withdraw this application?',
    bullets: ['mark it as withdrawn', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for withdrawing this application.',
    button: 'Confirm withdrawal', error: 'Enter a note explaining why this application is being withdrawn',
    reason: 'Application withdrawn', title: 'Case withdrawn', done: 'withdrawn',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Withdrawn'
  },
  withdrawdup: {
    store: 'waterC13WithdrawnDup', kind: 'withdrawn-duplicate', menu: 'Withdraw as duplicate', menuHint: 'The applicant has withdrawn it because it is a duplicate. Takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to withdraw this application as a duplicate?',
    bullets: ['mark it as withdrawn as a duplicate', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for withdrawing this application as a duplicate.',
    button: 'Confirm withdrawal', error: 'Enter a note explaining why this application is being withdrawn as a duplicate',
    reason: 'Application withdrawn as a duplicate', title: 'Case withdrawn as a duplicate', done: 'withdrawn as a duplicate',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Withdrawn'
  },
  reject: {
    store: 'waterC13Removed', kind: 'rejected', menu: 'Reject application', menuHint: 'Rejects it, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to reject this application?',
    bullets: ['reject the application', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for rejecting this application.',
    button: 'Confirm rejection', error: 'Enter a note explaining why you are rejecting this application',
    reason: 'Application rejected', title: 'Case rejected', done: 'rejected',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Rejected'
  },
  rejectdup: {
    store: 'waterC13Rejected', kind: 'rejected-duplicate', menu: 'Reject as duplicate', menuHint: 'Rejects it as a duplicate, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to reject this application as a duplicate?',
    bullets: ['reject it as a duplicate', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for rejecting this application as a duplicate.',
    button: 'Confirm rejection', error: 'Enter a note explaining why you are rejecting this application as a duplicate',
    reason: 'Application rejected as a duplicate', title: 'Case rejected as a duplicate', done: 'rejected as a duplicate',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Rejected'
  },
  return: {
    store: 'waterC13Returned', kind: 'returned', menu: 'Return to customer', menuHint: 'Sends it back to the customer, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to return this application to the customer?',
    bullets: ['return the application to the customer', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for returning this application to the customer.',
    button: 'Confirm return', error: 'Enter a note explaining why you are returning this application to the customer',
    reason: 'Application returned to customer', title: 'Case returned to customer', done: 'returned to the customer',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Returned'
  },
  // Not a decision a caseworker can make: only used to describe a case moved on by the bulk Progress list.
  progress: { store: 'waterC13Progressed', kind: 'progressed', title: 'Case progressed', done: 'progressed', after: 'It has moved to the next stage.', summary: 'Progressed' }
}
// The decisions offered on a case, in the order shown.
const WATERC13_MENU = ['withdraw', 'reject', 'return']
// Who a note or decision is recorded against: the person the SBI's issue is assigned to, otherwise the signed-in user.
function waterC13Author (d, sbi) {
  return (d.waterC13Who || {})[sbi] || WATERC13_USER
}
function waterC13Stamp (d) {
  const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  let h = d.getHours()
  const ap = h >= 12 ? 'pm' : 'am'
  h = h % 12 || 12
  return d.getDate() + ' ' + m[d.getMonth()] + ' ' + d.getFullYear() + ' at ' + h + ':' + String(d.getMinutes()).padStart(2, '0') + ap
}
function waterC13Session (req) {
  const d = req.session.data
  d.waterC13Rejected = d.waterC13Rejected || {}
  d.waterC13Capped = d.waterC13Capped || {}
  d.waterC13IssueState = d.waterC13IssueState || {}
  d.waterC13Removed = d.waterC13Removed || {}
  d.waterC13WithdrawnDup = d.waterC13WithdrawnDup || {}
  d.waterC13Returned = d.waterC13Returned || {}
  d.waterC13Withdrawn = d.waterC13Withdrawn || {}
  d.waterC13Progressed = d.waterC13Progressed || {}
  d.waterC13Notes = d.waterC13Notes || {}
  d.waterC13GroupNotes = d.waterC13GroupNotes || {} // customer contacts and resolve notes by SBI, newest first
  return d
}
// Context for a case page (any of the 200 applications), or null for an unknown ID.
function waterC13CaseCtx (req, id) {
  delete require.cache[require.resolve(waterC13CasesPath)]
  delete require.cache[require.resolve(waterC13AnswersPath)]
  const answers = require(waterC13AnswersPath)
  const cases = waterC13ScenarioCases(req)
  const c = cases.find(function (x) { return x.id === id })
  if (!c) return null
  const d = waterC13Session(req)
  const maps = waterC13Maps(req)
  const windowClosed = d.waterC13Window === 'closed'
  const others = cases.filter(function (x) { return x.sbi === c.sbi && (!x.closedOnly || windowClosed) }).map(function (x) {
    const st = waterC13StatusOf(x, maps)
    // likely: the same score and grant value as this case (from the data, so it does not
    // change when a case is removed and shows as 0%)
    return { id: x.id, isThis: x.id === id, status: st, tag: WATERC13_STATUS_TAG[st] }
  })
  const caseStatus = waterC13StatusOf(c, maps)
  // The one outcome record this case has, if any (a bulk Progress list record has no note).
  let outcome = null
  const typeOf = { 'Rejected as duplicate': 'rejectdup', 'Rejected': 'reject', 'Returned to customer': 'return', 'Withdrawn as duplicate': 'withdrawdup', 'Progressed': 'progress' }
  if (typeOf[caseStatus]) outcome = Object.assign({ type: typeOf[caseStatus] }, d[WATERC13_OUTCOMES[typeOf[caseStatus]].store][id])
  else if (caseStatus === 'Withdrawn' && d.waterC13Withdrawn[id]) outcome = Object.assign({ type: 'withdraw' }, d.waterC13Withdrawn[id])
  if (outcome && outcome.budget) outcome.budgetDisplay = wdGbp(outcome.budget)
  return {
    c: c, profile: answers.waterProfileFor(c), others: others, caseStatus: caseStatus,
    final: caseStatus !== 'Application received', outcome: outcome,
    seededWithdrawn: caseStatus === 'Withdrawn' && !d.waterC13Withdrawn[id],
    notes: d.waterC13Notes[id] || []
  }
}
function waterC13CaseOr (req, res, id) {
  res.set('Cache-Control', 'no-store')
  const ctx = waterC13CaseCtx(req, id)
  if (!ctx) res.redirect('/WaterManagementC13/caselist')
  return ctx
}
function waterC13GoTasks (res, id, extra) { res.redirect('/WaterManagementC13/case/tasks?id=' + id + (extra || '')) }

router.get('/WaterManagementC13/case/tasks', function (req, res) {
  const ctx = waterC13CaseOr(req, res, req.query.id)
  if (!ctx) return
  waterC13RenderTasks(req, res, ctx)
})
function waterC13RenderTasks (req, res, ctx, extra) {
  const d = waterC13Session(req)
  // The success banner belongs to the redirect straight after an outcome: show it once,
  // then clear the flag (and the page is no-store so Back never replays it).
  ctx.justDone = d.waterC13Flash === ctx.c.id
  delete d.waterC13Flash
  ctx.outcomeError = req.query.error === 'outcome'
  ctx.outcomes = WATERC13_OUTCOMES
  ctx.menu = WATERC13_MENU
  ctx.formType = ''      // the outcome picked when the form is shown again with an error
  ctx.formNotes = {}     // the notes typed so far, by outcome
  ctx.noteError = ''     // the outcome whose note is missing
  Object.assign(ctx, extra || {})
  res.render('WaterManagementC13/case/tasks', ctx)
}

// ----- the three outcomes -----
// 1. On Tasks the caseworker picks an outcome; each option reveals its note field (the
//    note is mandatory). 2. A confirmation page shows what will happen and the note.
//    3. Confirm records it. The chosen outcome + note wait in data.waterC13Pending[id].
router.post('/WaterManagementC13/case/outcome-choose', function (req, res) {
  const ctx = waterC13CaseOr(req, res, req.body.id)
  if (!ctx) return
  if (ctx.final) return waterC13GoTasks(res, ctx.c.id)
  const notes = {}
  WATERC13_MENU.forEach(function (k) { notes[k] = req.body['note-' + k] || '' })
  const type = req.body.type
  if (WATERC13_MENU.indexOf(type) === -1) return waterC13RenderTasks(req, res, ctx, { outcomeError: true, formNotes: notes })
  const text = String(notes[type]).trim()
  if (!text) return waterC13RenderTasks(req, res, ctx, { formType: type, formNotes: notes, noteError: type })
  const d = waterC13Session(req)
  d.waterC13Pending = d.waterC13Pending || {}
  d.waterC13Pending[ctx.c.id] = { type: type, note: text }
  req.session.save(function () { res.redirect('/WaterManagementC13/case/outcome?id=' + ctx.c.id) })
})
router.get('/WaterManagementC13/case/outcome', function (req, res) {
  const ctx = waterC13CaseOr(req, res, req.query.id)
  if (!ctx) return
  const pending = (waterC13Session(req).waterC13Pending || {})[ctx.c.id]
  if (ctx.final || !pending) return waterC13GoTasks(res, ctx.c.id)
  ctx.type = pending.type
  ctx.o = WATERC13_OUTCOMES[pending.type]
  ctx.note = pending.note
  res.render('WaterManagementC13/case/outcome', ctx)
})
router.post('/WaterManagementC13/case/outcome', function (req, res) {
  const ctx = waterC13CaseOr(req, res, req.body.id)
  if (!ctx) return
  const d = waterC13Session(req)
  const pending = (d.waterC13Pending || {})[ctx.c.id]
  if (ctx.final || !pending) return waterC13GoTasks(res, ctx.c.id)
  const o = WATERC13_OUTCOMES[pending.type]
  const now = new Date()
  const noteId = String(now.getTime())
  const rec = { ts: now.getTime(), display: waterC13Stamp(now), iso: now.toISOString(), by: waterC13Author(d, ctx.c.sbi), note: pending.note, noteId: noteId }
  d[o.store][ctx.c.id] = rec
  d.waterC13Notes[ctx.c.id] = [{ id: noteId, ts: rec.ts, display: rec.display, iso: rec.iso, reason: o.reason, note: pending.note, by: waterC13Author(d, ctx.c.sbi), kind: o.kind }].concat(d.waterC13Notes[ctx.c.id] || [])
  delete d.waterC13Pending[ctx.c.id]
  d.waterC13Flash = ctx.c.id
  // The kit keeps sessions in files and writes them AFTER the redirect headers have
  // gone out, so the next request could arrive before the outcome is stored. Save
  // first, then redirect.
  req.session.save(function () { waterC13GoTasks(res, ctx.c.id) })
})
router.get('/WaterManagementC13/case/remove', function (req, res) {
  waterC13GoTasks(res, encodeURIComponent(req.query.id || ''))
})


// ----- the other tabs -----
router.get('/WaterManagementC13/case/application', function (req, res) {
  const ctx = waterC13CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementC13/case/application', Object.assign(ctx, require(waterC13AnswersPath).waterApplication(ctx.c)))
})
router.get('/WaterManagementC13/case/timeline', function (req, res) {
  const ctx = waterC13CaseOr(req, res, req.query.id)
  if (!ctx) return
  const c = ctx.c
  // Application received: the case's date at a made-up working-hours time.
  const h = ((c.seed * 2654435761) >>> 0) >>> 9
  const recv = new Date(grassDateVal(c.date))
  recv.setHours(8 + h % 9, (h >>> 4) % 60)
  const titles = { capped: 'Capped value set', 'rejected-duplicate': 'Application rejected as a duplicate', rejected: 'Application rejected', 'withdrawn-duplicate': 'Application withdrawn as a duplicate', returned: 'Application returned to customer', withdrawn: 'Application withdrawn', progressed: 'Application progressed', note: 'Note added', contacted: 'Customer contacted', resolved: 'Marked as completed' }
  const events = ctx.notes.map(function (n) {
    return { title: titles[n.kind] || 'Note added', by: n.by, ts: n.ts, display: n.display, iso: n.iso, noteId: n.id }
  })
  // Progressed in bulk by Progress list (no note).
  if (ctx.outcome && ctx.outcome.type === 'progress' && !ctx.outcome.noteId) {
    events.push({ title: 'Application progressed', by: ctx.outcome.by, ts: ctx.outcome.ts, display: ctx.outcome.display, iso: ctx.outcome.iso })
  }
  if (ctx.seededWithdrawn) {
    // Withdrawn by the applicant a few days after it was received (made up from the ID).
    const w = new Date(recv.getTime() + (3 + (h >>> 3) % 20) * 86400000)
    w.setHours(9 + (h >>> 7) % 8, (h >>> 11) % 60)
    events.push({ title: 'Application withdrawn', by: 'the applicant', ts: w.getTime(), display: waterC13Stamp(w), iso: w.toISOString() })
  }
  events.push({ title: 'Application received', by: 'the applicant', ts: recv.getTime(), display: waterC13Stamp(recv), iso: recv.toISOString() })
  events.sort(function (a, b) { return b.ts - a.ts })
  ctx.events = events
  res.render('WaterManagementC13/case/timeline', ctx)
})
router.get('/WaterManagementC13/case/notes', function (req, res) {
  const ctx = waterC13CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementC13/case/notes', ctx)
})
router.get('/WaterManagementC13/case/add-note', function (req, res) {
  const ctx = waterC13CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementC13/case/add-note', ctx)
})
router.post('/WaterManagementC13/case/add-note', function (req, res) {
  const ctx = waterC13CaseOr(req, res, req.body.id)
  if (!ctx) return
  const text = String(req.body.noteText || '').trim()
  if (!text) {
    ctx.error = 'Enter a note'
    return res.render('WaterManagementC13/case/add-note', ctx)
  }
  const d = waterC13Session(req)
  const now = new Date()
  d.waterC13Notes[ctx.c.id] = [{ id: String(now.getTime()), ts: now.getTime(), display: waterC13Stamp(now), iso: now.toISOString(), reason: 'Note added', note: text, by: waterC13Author(d, ctx.c.sbi), kind: 'note' }].concat(d.waterC13Notes[ctx.c.id] || [])
  req.session.save(function () { res.redirect('/WaterManagementC13/case/notes?id=' + ctx.c.id) })
})

// ===== Water management Cleaning and modelling 1.4 (copy of 1.3; own routes, views, data and session keys) =====
// ============================================================
// Water management — caselist (200 cases, no paging, no assignment, three tabs).
// Search on Case ID or SBI. Cases are ranked by score (highest first, earliest
// application wins a tie); Cumulative value is the running total of Grant value down
// that ranking, so it stays fixed to each case when the table is re-sorted or
// searched. Data: data/water-management-cases.js.
// ============================================================
const waterC14CasesPath = path.join(__dirname, 'data', 'water-management-c14-cases.js')
// Three tabs over the same 200 cases (?tab=):
//   dedupe  (default) - applications on an SBI that has more than one case, grouped by
//                       SBI, no cumulative value; these open as cases (duplicate check)
//   ranking           - ranked by score with Cumulative value, the budget line and the
//                       Progress list button
//   all               - full case list, Grasslands columns (no assignment, so no Select
//                       or Assignee): ID, Business, SBI, Submitted, Value (£K), Stage, Status
// Statuses: Application received; the five decisions a caseworker can make (Withdrawn, Withdrawn as
// duplicate, Rejected, Rejected as duplicate, Returned to customer); Withdrawn can also come from the data
// file; Progressed (session, only via the bulk Progress list: it is no longer a case decision).
// The budgeting panel above the tabs is client-side (see the template).
const WATERC14_TABS = ['dedupe', 'ranking', 'all']
const WATERC14_SORT_KEYS = {
  dedupe: ['id', 'sbi', 'score', 'value', 'date', 'status'],
  ranking: ['id', 'sbi', 'score', 'value', 'cumulative', 'date'],
  all: ['id', 'business', 'sbi', 'date', 'value', 'stage', 'status']
}
const WATERC14_STATUS_TAG = { 'Application received': 'grey', 'Progressed': 'green', 'Withdrawn': 'orange', 'Withdrawn as duplicate': 'orange', 'Rejected': 'red', 'Rejected as duplicate': 'red', 'Returned to customer': 'blue' }
// Ranking order: Application received first (the only ones that count towards the cumulative value
// and can be promoted), then the rest by status, each group by score. Scores are never changed by an outcome.
const WATERC14_STATUS_ORDER = ['Application received', 'Progressed', 'Returned to customer', 'Rejected as duplicate', 'Rejected', 'Withdrawn as duplicate', 'Withdrawn']
// Cap on the total grant value claimable by one SBI across all its applications.
const WATERC14_SBI_CAP = 300000
const WATERC14_DEFAULT_BUDGET = 15000000

// The application window. Open (the start): only the 45 applications marked early: true in the data file. Closed (the
// footer link): every application, including the late one. Case and issue states carry over from open to closed; the
// one exception is in waterC14CloseWindow. res.locals.waterC14Scenario ('early' / 'current') tells the templates which
// data is showing (footer text and the saved modelling settings).
function waterC14WindowClosed (req) {
  return !!(req.session && req.session.data && req.session.data.waterC14Window === 'closed')
}
function waterC14ScenarioCases (req) {
  const cases = require(waterC14CasesPath).cases
  return waterC14WindowClosed(req) ? cases : cases.filter(function (c) { return c.early })
}
// Closing the window brings in new applications. A Completed issue that gets a new one changes to Check again,
// with the same assignee. Everything else (including the notes on the earlier cases) stays as it was.
function waterC14CloseWindow (req) {
  if (waterC14WindowClosed(req)) return
  const d = waterC14Session(req)
  const added = require(waterC14CasesPath).cases.filter(function (c) { return !c.early })
  added.forEach(function (c) {
    if (d.waterC14IssueState[c.sbi] === 'complete') d.waterC14IssueState[c.sbi] = 'recheck'
  })
  d.waterC14Window = 'closed'
}
router.use('/WaterManagementC14', function (req, res, next) {
  res.locals.waterC14Scenario = waterC14WindowClosed(req) ? 'current' : 'early'
  next()
})
// Case pages have a single Back link: to the list or SBI page the case was opened from, else All cases.
router.use('/WaterManagementC14/case', function (req, res, next) {
  const from = String(req.get('referer') || '').match(/\/WaterManagementC14\/(caselist|issue)(\?[^#]*)?$/)
  const d = (req.session && req.session.data) || {}
  if (from) d.waterC14CaseBack = from[0]
  res.locals.waterC14CaseBack = d.waterC14CaseBack || '/WaterManagementC14/caselist?tab=all'
  next()
})
router.get('/WaterManagementC14/window-closed', function (req, res) {
  waterC14CloseWindow(req)
  // Stay on the start page or a list tab.
  const from = String(req.get('referer') || '')
  const to = /\/WaterManagementC14\/start/.test(from) ? 'start' : 'caselist?tab=' + (/tab=all/.test(from) ? 'all' : (/tab=ranking/.test(from) ? 'ranking' : 'dedupe'))
  req.session.save(function () { res.redirect('/WaterManagementC14/' + to) })
})
function waterC14Maps (req) {
  const d = (req.session && req.session.data) || {}
  return { rejectedDup: d.waterC14Rejected || {}, rejected: d.waterC14Removed || {}, withdrawnDup: d.waterC14WithdrawnDup || {}, withdrawn: d.waterC14Withdrawn || {}, returned: d.waterC14Returned || {}, progressed: d.waterC14Progressed || {} }
}
function waterC14StatusOf (c, maps) {
  if (maps.rejectedDup[c.id]) return 'Rejected as duplicate'
  if (maps.rejected[c.id]) return 'Rejected'
  if (maps.returned[c.id]) return 'Returned to customer'
  if (maps.withdrawnDup[c.id]) return 'Withdrawn as duplicate'
  if (c.status === 'Withdrawn' || maps.withdrawn[c.id]) return 'Withdrawn'
  if (maps.progressed[c.id]) return 'Progressed'
  return 'Application received'
}
// Whether a ranked row belongs on Model the list: anything not withdrawn or rejected.
function waterC14InModel (r) {
  return !/^(Withdrawn|Rejected)/.test(r.status)
}
// Every case, ranked: live applications (not rejected, withdrawn or returned) first by score
// (highest first, earliest date breaks a tie), then the ones out of the running.
// Cumulative value only counts live applications. Also the score tiers the budget
// panel needs (a tier is funded only if every case at that score fits).
function waterC14Ranked (req) {
  delete require.cache[require.resolve(waterC14CasesPath)]
  delete require.cache[require.resolve(waterC14AnswersPath)]
  const answers = require(waterC14AnswersPath)
  const maps = waterC14Maps(req)
  // A late application (closedOnly) only exists once the application window has closed.
  const windowClosed = !!(req.session && req.session.data && req.session.data.waterC14Window === 'closed')
  const cases = waterC14ScenarioCases(req).filter(function (c) { return !c.closedOnly || windowClosed })
  const sbiCount = {}
  cases.forEach(function (c) { sbiCount[c.sbi] = (sbiCount[c.sbi] || 0) + 1 })
  // Capping: the applications for one SBI can only add up to the cap (cumulatively, best score
  // first, earliest date breaking a tie). Applications still in play or already progressed take
  // part, so a capped value stays put once the list is progressed. Value is kept; the capped
  // value is what ranking and cumulative value use.
  const capped = {}
  const used = {}
  cases.filter(function (c) { const s = waterC14StatusOf(c, maps); return s === 'Application received' || s === 'Progressed' })
    .sort(function (a, b) { return (b.score - a.score) || (grassDateVal(a.date) - grassDateVal(b.date)) || (a.id < b.id ? -1 : 1) })
    .forEach(function (c) {
      const room = Math.max(0, WATERC14_SBI_CAP - (used[c.sbi] || 0))
      capped[c.id] = Math.min(c.value, room)
      used[c.sbi] = (used[c.sbi] || 0) + capped[c.id]
    })
  const effValue = function (c) { return capped[c.id] === undefined ? c.value : capped[c.id] }
  const rows = cases.map(function (c) {
    const status = waterC14StatusOf(c, maps)
    const live = status === 'Application received'
    return Object.assign({}, c, {
      dateVal: grassDateVal(c.date), status: status, tag: WATERC14_STATUS_TAG[status], live: live,
      removed: status === 'Rejected' || status === 'Rejected as duplicate', multi: sbiCount[c.sbi] > 1,
      value: effValue(c), originalValue: c.value, originalDisplay: wdGbp(c.value), capped: effValue(c) !== c.value,
      valueDisplay: wdGbp(effValue(c)), valueK: (effValue(c) / 1000).toFixed(1),
      stage: status === 'Progressed' ? 'Agreement' : (live ? 'Application' : '—')
    })
  })
  rows.sort(function (a, b) { return (WATERC14_STATUS_ORDER.indexOf(a.status) - WATERC14_STATUS_ORDER.indexOf(b.status)) || (b.score - a.score) || (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1) })
  let running = 0
  const tiers = []
  rows.forEach(function (r, i) {
    r.rank = i + 1
    if (!r.live) { r.cumulative = null; r.cumulativeDisplay = '–'; return }
    running += r.value
    r.cumulative = running
    r.cumulativeDisplay = wdGbp(running)
    const t = tiers[tiers.length - 1]
    if (t && t.score === r.score) { t.count++; t.cumulative = running } else tiers.push({ score: r.score, count: 1, cumulative: running })
  })
  return { rows: rows, tiers: tiers, answers: answers }
}
// What "within the budget" means for a budget: every live application at or above the
// lowest score whose whole tier fits.
// A pass score (the selected row) sets the line. Retention does not change which applications are progressed.
// Never a split group.
function waterC14MaxAttrition () { return Infinity } // any score can be used, no attrition limit
function waterC14WithinBudget (base, budget, attrition, pass, maxAttrition) {
  attrition = attrition || 0
  const tiers = base.tiers
  let k0 = 0
  while (k0 < tiers.length && tiers[k0].cumulative <= budget) k0++
  const cc = []
  tiers.reduce(function (n, t, idx) { n += t.count; cc[idx] = n; return n }, 0)
  const baseCount = k0 ? cc[k0 - 1] : 0
  let k = k0
  if ((baseCount || maxAttrition === Infinity) && pass !== null && pass !== undefined) {
    // cases at or above the pass score
    let idx = -1
    tiers.forEach(function (t, n) { if (t.score >= pass) idx = n })
    k = maxAttrition === Infinity && idx >= 0 ? idx + 1 : Math.max(k0, idx + 1)
  }
  while (k > k0 && baseCount && (cc[k - 1] / baseCount - 1) * 100 > maxAttrition) k--
  const impliedAttrition = 0 // 1.4 works on retention; the score comes from the selected row only
  const minScore = k ? tiers[k - 1].score : null
  const within = minScore === null ? [] : base.rows.filter(function (r) { return r.live && r.score >= minScore })
  const allocated = k ? tiers[k - 1].cumulative : 0
  return {
    budget: budget, attrition: impliedAttrition, baseCount: baseCount,
    minScore: minScore, withinCount: within.length, allocated: allocated, unspent: budget - allocated,
    toProgress: within.filter(function (r) { return r.status === 'Application received' })
  }
}
function waterC14PassParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? null : n
}
function waterC14AttritionParam (v, maxAttrition) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? 0 : Math.min(maxAttrition, n)
}
function waterC14BudgetParam (v) {
  const n = parseInt(String(v === undefined ? '' : v).replace(/[^0-9]/g, ''), 10)
  return isNaN(n) ? WATERC14_DEFAULT_BUDGET : n
}
// Issues for Clean the list: one per SBI with more than one application. Four states: Not started; In progress (the Set to
// In progress button); Completed (Mark as completed); Check again (a new application arrived on a Completed issue).
// Contacting the customer does not change the state.
function waterC14Issues (req, base) {
  const d = (req.session && req.session.data) || {}
  const st = d.waterC14IssueState || {}
  const issueMap = {}
  base.rows.forEach(function (r) { if (r.multi) (issueMap[r.sbi] = issueMap[r.sbi] || []).push(r) })
  return Object.keys(issueMap).sort().map(function (sbi) {
    const rs = issueMap[sbi]
    // Value of the applications still open: withdrawn and rejected (incl. as duplicate) cases are left out
    const liveValue = rs.filter(function (r) { return !/^(Withdrawn|Rejected)/.test(r.status) }).reduce(function (n, r) { return n + r.originalValue }, 0)
    // e.g. '2 withdrawn, 1 rejected', shown after the number of applications
    const outNote = ['Withdrawn', 'Rejected'].map(function (word) {
      const n = rs.filter(function (r) { return r.status.indexOf(word) === 0 }).length
      return n ? n + ' ' + word.toLowerCase() : ''
    }).filter(Boolean).join(', ')
    return { sbi: sbi, business: base.answers.waterBusinessName(rs[0]), who: (d.waterC14Who || {})[sbi] || '', count: rs.length, outNote: outNote, valueDisplay: wdGbp(liveValue), lastContact: (((d.waterC14GroupNotes || {})[sbi] || []).filter(function (n) { return n.kind === 'contacted' })[0] || {}).display || '', state: st[sbi] === 'complete' ? 'done' : (st[sbi] === 'recheck' ? 'recheck' : (st[sbi] === 'open' ? 'started' : 'new')) }
  })
}
// Window closed scenario: the cleaning from the window-open state is done (duplicates rejected, issues
// owned and completed) and only the late application on SBI 613048257 is left open. Switching back to
// Window open takes the seeded work out again so that state starts with three open issues.
const WATERC14_SEED = {
  rejected: { '300245': '301489', '301085': '301489', '300348': '301305', '300819': '301483', '302002': '302001', '302003': '302004', '302008': '302007' },
  who: { '244666513': 'M Walker', '824231248': 'R Singh', '613048257': 'A Jones', '357902146': 'T Okafor', '468013579': 'M Walker', '579124680': 'R Singh', '680235791': 'A Jones' },
  state: { '244666513': 'complete', '824231248': 'complete', '613048257': 'recheck', '357902146': 'complete', '468013579': 'complete', '579124680': 'complete', '680235791': 'complete' }
}
function waterC14SeedWindow (req, state) {
  const d = waterC14Session(req)
  const cases = require(waterC14CasesPath).cases
  const idOf = function (seed) { const c = cases.filter(function (x) { return String(x.seed) === seed })[0]; return c ? c.id : null }
  if (state === 'closed' && !d.waterC14ClosedSeeded) {
    const now = new Date()
    d.waterC14ClosedSeeded = true
    Object.keys(WATERC14_SEED.rejected).forEach(function (seed) {
      const id = idOf(seed)
      if (!id || d.waterC14Removed[id]) return
      const sbi = cases.filter(function (c) { return c.id === id })[0].sbi
      const by = (d.waterC14Who || {})[sbi] || WATERC14_SEED.who[sbi] || WATERC14_USER
      const note = 'Duplicate of ' + idOf(WATERC14_SEED.rejected[seed]) + ' found while cleaning the list.'
      d.waterC14Removed[id] = { ts: now.getTime(), display: waterC14Stamp(now), iso: now.toISOString(), by: by, note: note, noteId: 'seed' + id }
      d.waterC14Notes[id] = [{ id: 'seed' + id, ts: now.getTime(), display: waterC14Stamp(now), iso: now.toISOString(), reason: 'Application rejected', note: note, by: by, kind: 'rejected' }].concat(d.waterC14Notes[id] || [])
    })
    d.waterC14Who = d.waterC14Who || {}
    Object.keys(WATERC14_SEED.who).forEach(function (sbi) { if (!d.waterC14Who[sbi]) d.waterC14Who[sbi] = WATERC14_SEED.who[sbi] })
    Object.keys(WATERC14_SEED.state).forEach(function (sbi) { if (!d.waterC14IssueState[sbi]) d.waterC14IssueState[sbi] = WATERC14_SEED.state[sbi] })
  } else if (state === 'open' && d.waterC14ClosedSeeded) {
    d.waterC14ClosedSeeded = false
    Object.keys(WATERC14_SEED.rejected).forEach(function (seed) {
      const id = idOf(seed)
      if (!id) return
      delete d.waterC14Removed[id]; delete d.waterC14Notes[id]
    })
    Object.keys(WATERC14_SEED.who).forEach(function (sbi) { delete (d.waterC14Who || {})[sbi] })
    Object.keys(WATERC14_SEED.state).forEach(function (sbi) {
      delete d.waterC14IssueState[sbi]
      delete (d.waterC14GroupNotes || {})[sbi]
      // Contact notes on the issue's cases go with its state.
      cases.filter(function (c) { return c.sbi === sbi }).forEach(function (c) {
        if ((d.waterC14Notes || {})[c.id]) d.waterC14Notes[c.id] = d.waterC14Notes[c.id].filter(function (n) { return n.kind !== 'contacted' && n.kind !== 'resolved' && n.kind !== 'issue-note' })
      })
    })
  }
}
function waterC14View (req) {
  const d = req.session && req.session.data
  if (d) delete d.waterC14Flash // opening the list means a removal banner has gone
  if (d && (req.query.window === 'open' || req.query.window === 'closed')) {
    // Closing goes through waterC14CloseWindow, so a Completed issue with a new application becomes Check again.
    if (req.query.window === 'closed') waterC14CloseWindow(req)
    d.waterC14Window = req.query.window
    req.res.locals.waterC14Scenario = req.query.window === 'closed' ? 'current' : 'early'
    waterC14SeedWindow(req, req.query.window)
  }
  const tab = WATERC14_TABS.indexOf(req.query.tab) === -1 ? 'dedupe' : req.query.tab
  const base = waterC14Ranked(req)
  let rows = base.rows.slice()
  if (tab === 'dedupe') rows = rows.filter(function (r) { return r.multi })
  // Withdrawn and rejected cases are not part of the modelled list; All cases still has every one.
  if (tab === 'ranking') rows = rows.filter(waterC14InModel)
  if (tab === 'all') rows.forEach(function (r) { r.business = base.answers.waterBusinessName(r) })
  const search = (req.query.searchWater !== undefined ? req.query.searchWater : '').toString()
  const term = search.trim().toLowerCase()
  if (term) rows = rows.filter(function (r) { return r.id.toLowerCase().indexOf(term) !== -1 || r.sbi.indexOf(term) !== -1 })
  // Default orders: ranking = the ranking itself, dedupe = grouped by SBI, all = by date, most recent first.
  const keys = WATERC14_SORT_KEYS[tab]
  const defaultSort = tab === 'ranking' ? 'rank' : (tab === 'dedupe' ? 'sbi' : 'date')
  const sort = keys.indexOf(req.query.sort) === -1 ? defaultSort : req.query.sort
  const dir = req.query.dir === 'desc' || (tab === 'all' && keys.indexOf(req.query.sort) === -1) ? 'desc' : 'asc'
  if (sort !== 'rank') {
    const f = dir === 'desc' ? -1 : 1
    const val = function (r) {
      if (sort === 'date') return r.dateVal
      if (sort === 'value') return r.originalValue
      if (sort === 'cumulative') return r.cumulative === null ? Infinity : r.cumulative
      if (sort === 'business') return String(r.business).toLowerCase()
      return r[sort]
    }
    rows.sort(function (a, b) {
      const av = val(a); const bv = val(b)
      const c = av < bv ? -1 : av > bv ? 1 : 0
      // within a group (e.g. one SBI) show the best score first
      return c * f || (b.score - a.score) || (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1)
    })
  }
  const flash = d && d.waterC14ListFlash
  if (d) delete d.waterC14ListFlash
  // The state of the application window: 'open' (inputs can change, the list cannot be progressed)
  // or 'closed' (the modelled list can be progressed). Set from the index links, then remembered.
  const windowState = (d && d.waterC14Window) || 'open'
  // SBIs where capping has occurred (the applications add up to more than the cap).
  const bySbi = {}
  base.rows.forEach(function (r) { if (r.live) (bySbi[r.sbi] = bySbi[r.sbi] || []).push(r) })
  const cappedSbis = []
  const capSeen = {}
  base.rows.forEach(function (r) {
    if (!r.capped || capSeen[r.sbi]) return
    capSeen[r.sbi] = true
    const rs = base.rows.filter(function (x) { return x.sbi === r.sbi && (x.live || x.status === 'Progressed') })
    cappedSbis.push({
      sbi: r.sbi, business: base.answers.waterBusinessName(r), count: rs.length,
      cappedCount: rs.filter(function (x) { return x.capped }).length,
      totalDisplay: wdGbp(rs.reduce(function (t, x) { return t + x.originalValue }, 0)),
      cappedTotalDisplay: wdGbp(rs.reduce(function (t, x) { return t + x.value }, 0))
    })
  })
  cappedSbis.sort(function (a, b) { return a.sbi < b.sbi ? -1 : 1 })
  // "Cleaning finished" is recorded once from Clean the list; the success banner shows once on Scoring and ranking.
  const cleaning = (d && d.waterC14CleaningFinished) || null
  const cleanFlash = !!(d && d.waterC14CleanFlash)
  if (d && tab === 'ranking') delete d.waterC14CleanFlash
  // Readiness summary inputs: scores of applications still awaiting a decision, and SBIs with more than one of them.
  const liveScores = base.rows.filter(function (r) { return r.status === 'Application received' }).map(function (r) { return r.score })
  const multiSbis = []
  Object.keys(bySbi).forEach(function (sbi) { if (bySbi[sbi].length > 1) multiSbis.push(bySbi[sbi].map(function (r) { return r.score })) })
  // SBIs with more than one application, for the "Review a single SBI" autocomplete on Clean the list.
  const sbiOptions = []
  const seenOpt = {}
  base.rows.forEach(function (r) {
    if (!r.multi || seenOpt[r.sbi]) return
    seenOpt[r.sbi] = true
    sbiOptions.push({ sbi: r.sbi, business: base.answers.waterBusinessName(r) })
  })
  sbiOptions.sort(function (x, y) { return x.sbi < y.sbi ? -1 : 1 })
  // Every SBI on the list, for the search autocomplete on Model the list.
  const allSbiOptions = []
  const seenAll = {}
  base.rows.filter(waterC14InModel).forEach(function (r) {
    if (seenAll[r.sbi]) return
    seenAll[r.sbi] = true
    allSbiOptions.push({ sbi: r.sbi, business: base.answers.waterBusinessName(r) })
  })
  allSbiOptions.sort(function (x, y) { return x.sbi < y.sbi ? -1 : 1 })
  // All cases search suggestions: every Case ID, then every SBI once.
  const caseOptions = tab !== 'all' ? [] : base.rows.map(function (r) { return { value: r.id, business: base.answers.waterBusinessName(r) } })
    .concat(base.rows.filter(function (r, n) { return base.rows.findIndex(function (x) { return x.sbi === r.sbi }) === n }).map(function (r) { return { value: r.sbi, business: base.answers.waterBusinessName(r) } }))
  const issues = waterC14Issues(req, base)
  const issuesDone = issues.filter(function (j) { return j.state === 'done' }).length
  return { caseOptions: caseOptions, issues: issues, issuesDone: issuesDone, sbiOptions: sbiOptions, cleaning: cleaning, cleanFlash: cleanFlash, liveScores: liveScores, multiSbis: multiSbis, openIssues: issues.length - issuesDone, allSbiOptions: allSbiOptions, cappedSbis: cappedSbis, windowState: windowState, cap: WATERC14_SBI_CAP, capDisplay: wdGbp(WATERC14_SBI_CAP), tab: tab, rows: rows, total: rows.length, sort: sort, dir: dir, search: search, tiers: base.tiers, defaultBudget: WATERC14_DEFAULT_BUDGET, flash: flash || null }
}
// An issue: the applications on one SBI. A Completed issue is read only, with Re-open checks.
function waterC14IssueRows (base, sbi) {
  return base.rows.filter(function (r) { return r.sbi === sbi && r.multi }).sort(function (a, b) { return (a.dateVal - b.dateVal) || (a.id < b.id ? -1 : 1) })
}
// Who owns an issue: one of four caseworkers, or blank. Set from the Assign screen.
const WATERC14_WHO = ['A Jones', 'M Walker', 'R Singh', 'T Okafor']
// Assign screen (same pattern as Grasslands): tick issues on Clean the list, choose Assign, pick a caseworker.
function waterC14SelectedSbis (req) {
  const v = req.query.sbi
  return (Array.isArray(v) ? v : (v ? [v] : [])).map(String).filter(function (x) { return /^[0-9]+$/.test(x) })
}
router.get('/WaterManagementC14/issue-assign', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const ids = waterC14SelectedSbis(req)
  const picked = waterC14Issues(req, waterC14Ranked(req)).filter(function (j) { return ids.indexOf(j.sbi) !== -1 })
  const selected = picked.map(function (j) {
    return Object.assign({}, j, { removeIds: picked.filter(function (o) { return o.sbi !== j.sbi }).map(function (o) { return o.sbi }) })
  })
  if (!selected.length) return res.redirect('/WaterManagementC14/caselist?tab=dedupe&assignError=1')
  res.render('WaterManagementC14/assign', { openIssues: waterC14Issues(req, waterC14Ranked(req)).filter(function (j) { return j.state !== 'done' }).length, selected: selected, caseworkers: WATERC14_WHO, anyAssigned: selected.some(function (j) { return j.who }) })
})
router.get('/WaterManagementC14/issue-assign-confirm', function (req, res) {
  const d = req.session.data
  d.waterC14Who = d.waterC14Who || {}
  const who = String(req.query.assignee || '')
  if (WATERC14_WHO.indexOf(who) !== -1) {
    waterC14SelectedSbis(req).forEach(function (sbi) { d.waterC14Who[sbi] = who })
  }
  req.session.save(function () { res.redirect('/WaterManagementC14/caselist?tab=dedupe') })
})
// Compare every application on one SBI side by side (opens in a new tab from the issue).
router.get('/WaterManagementC14/compare', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterC14Ranked(req)
  const rows = waterC14IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementC14/caselist?tab=dedupe')
  const compare = require('./data/water-compare.js').buildCompare(rows, require(waterC14AnswersPath).waterApplication)
  res.render('WaterManagementC14/compare', { sbi: sbi, business: base.answers.waterBusinessName(rows[0]), compare: compare })
})
// Download the same comparison as a CSV: one row per question, one column per application.
router.get('/WaterManagementC14/compare.csv', function (req, res) {
  const sbi = String(req.query.sbi || '')
  const base = waterC14Ranked(req)
  const rows = waterC14IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementC14/caselist?tab=dedupe')
  const compare = require('./data/water-compare.js').buildCompare(rows, require(waterC14AnswersPath).waterApplication)
  const clean = function (v) {
    if (v === null || v === undefined) return 'Not asked'
    return String(v).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&middot;/g, '-').replace(/&nbsp;/g, ' ').replace(/&pound;/g, '£').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').trim()
  }
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Section', 'Question'].concat(compare.cases.map(function (c) { return 'Case ' + c.id })).map(q).join(',')]
  compare.sections.forEach(function (sec) {
    sec.rows.forEach(function (r) { lines.push([sec.title, r.label].concat(r.values.map(clean)).map(q).join(',')) })
  })
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="compare-sbi-' + sbi + '.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.get('/WaterManagementC14/issue', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterC14Ranked(req)
  const rows = waterC14IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementC14/caselist?tab=dedupe')
  const d = waterC14Session(req)
  // What each application is asking to build, from its application data (shown in the issue table).
  const waterApp = require(waterC14AnswersPath).waterApplication
  rows.forEach(function (r) {
    const app = waterApp(r)
    const resType = app.items.chosen.filter(function (x) { return /reservoir/i.test(x) })[0]
    r.reservoir = app.items.reservoir ? (resType || 'Reservoir') + ', ' + app.items.reservoir : ''
    r.tank = app.items.tank || ''
    r.pipework = app.items.main || ''
    r.sources = (app.waterSources || []).join(', ')
    r.loc = app.loc
  })
  // Capping issue: the open applications on this SBI (not withdrawn or rejected) add up to more than the £300K cap
  const openTotal = rows.filter(function (r) { return !/^(Withdrawn|Rejected)/.test(r.status) }).reduce(function (n, r) { return n + r.originalValue }, 0)
  res.render('WaterManagementC14/issue', { view: { tiers: base.tiers, defaultBudget: WATERC14_DEFAULT_BUDGET }, openIssues: waterC14Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, capping: openTotal > WATERC14_SBI_CAP, openTotalDisplay: wdGbp(openTotal), capDisplay: wdGbp(WATERC14_SBI_CAP), sbi: sbi, business: base.answers.waterBusinessName(rows[0]), started: d.waterC14IssueState[sbi] === 'open', rows: rows, complete: d.waterC14IssueState[sbi] === 'complete', recheck: d.waterC14IssueState[sbi] === 'recheck', groupNotes: (d.waterC14GroupNotes || {})[sbi] || [], who: (d.waterC14Who || {})[sbi] || '' })
})
// Set to In progress: Not started -> In progress. Only then are Contact customer and Mark as completed offered.
router.post('/WaterManagementC14/issue-start', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterC14Session(req)
  const state = d.waterC14IssueState[sbi]
  if (waterC14IssueRows(waterC14Ranked(req), sbi).length && state !== 'complete' && state !== 'recheck') d.waterC14IssueState[sbi] = 'open'
  req.session.save(function () { res.redirect('/WaterManagementC14/issue?sbi=' + encodeURIComponent(sbi)) })
})
// An issue the customer can be contacted about: In progress or Check again.
function waterC14CanContact (d, sbi) { return /^(open|recheck)$/.test(d.waterC14IssueState[sbi] || '') }
// Contact customer: the caseworker has already written to the customer in the CRM. A page asks for the CRM case ID
// (mandatory) and a note (optional). Confirm adds them to the issue's Group notes (the status does not change) and adds them as a case note to
// every case on the SBI. The note itself is not shown on the issue screens.
function waterC14RenderContact (req, res, sbi, extra) {
  const base = waterC14Ranked(req)
  const rows = waterC14IssueRows(base, sbi)
  res.render('WaterManagementC14/issue-contact', Object.assign({ caseIds: rows.map(function (r) { return r.id }).join(', ') }, { openIssues: waterC14Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, sbi: sbi, business: base.answers.waterBusinessName(rows[0]), count: rows.length, capDisplay: wdGbp(WATERC14_SBI_CAP), crmId: '', contactNote: '', error: '' }, extra || {}))
}
router.get('/WaterManagementC14/issue-contact', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const d = waterC14Session(req)
  if (!waterC14IssueRows(waterC14Ranked(req), sbi).length) return res.redirect('/WaterManagementC14/caselist?tab=dedupe')
  if (!waterC14CanContact(d, sbi)) return res.redirect('/WaterManagementC14/issue?sbi=' + encodeURIComponent(sbi))
  waterC14RenderContact(req, res, sbi)
})
router.post('/WaterManagementC14/issue-contact', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterC14Session(req)
  const rows = waterC14IssueRows(waterC14Ranked(req), sbi)
  const back = '/WaterManagementC14/issue?sbi=' + encodeURIComponent(sbi)
  if (!rows.length || !waterC14CanContact(d, sbi)) return res.redirect(back)
  const crmId = String(req.body.crmId || '').trim().slice(0, 40)
  const contactNote = String(req.body.contactNote || '').replace(/\r\n/g, '\n').trim()
  if (!crmId) return waterC14RenderContact(req, res, sbi, { contactNote: contactNote, error: 'Enter the CRM case ID' })
  const now = new Date()
  const rec = { id: String(now.getTime()), ts: now.getTime(), display: waterC14Stamp(now), iso: now.toISOString(), reason: 'Customer contacted', note: 'CRM case ID: ' + crmId + (contactNote ? '\n\n' + contactNote : ''), by: waterC14Author(d, sbi), kind: 'contacted' }
  rows.forEach(function (row) { d.waterC14Notes[row.id] = [Object.assign({}, rec)].concat(d.waterC14Notes[row.id] || []) })
  d.waterC14GroupNotes[sbi] = [Object.assign({}, rec)].concat(d.waterC14GroupNotes[sbi] || [])
  req.session.save(function () { res.redirect(back) })
})
// Add note: a note on the issue (In progress or Check again) without contacting the customer. No CRM case ID.
function waterC14RenderNote (req, res, sbi, error) {
  const base = waterC14Ranked(req)
  const rows = waterC14IssueRows(base, sbi)
  res.render('WaterManagementC14/issue-note', { openIssues: waterC14Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, sbi: sbi, business: base.answers.waterBusinessName(rows[0]), count: rows.length, error: error || '' })
}
router.get('/WaterManagementC14/issue-note', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const d = waterC14Session(req)
  if (!waterC14IssueRows(waterC14Ranked(req), sbi).length) return res.redirect('/WaterManagementC14/caselist?tab=dedupe')
  if (!waterC14CanContact(d, sbi)) return res.redirect('/WaterManagementC14/issue?sbi=' + encodeURIComponent(sbi))
  waterC14RenderNote(req, res, sbi)
})
router.post('/WaterManagementC14/issue-note', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterC14Session(req)
  const rows = waterC14IssueRows(waterC14Ranked(req), sbi)
  const back = '/WaterManagementC14/issue?sbi=' + encodeURIComponent(sbi)
  if (!rows.length || !waterC14CanContact(d, sbi)) return res.redirect(back)
  const text = String(req.body.issueNote || '').trim()
  if (!text) return waterC14RenderNote(req, res, sbi, 'Enter a note')
  const now = new Date()
  const rec = { id: String(now.getTime()), ts: now.getTime(), display: waterC14Stamp(now), iso: now.toISOString(), reason: 'Note added', note: text, by: waterC14Author(d, sbi), kind: 'issue-note' }
  rows.forEach(function (row) { d.waterC14Notes[row.id] = [Object.assign({}, rec)].concat(d.waterC14Notes[row.id] || []) })
  d.waterC14GroupNotes[sbi] = [Object.assign({}, rec)].concat(d.waterC14GroupNotes[sbi] || [])
  req.session.save(function () { res.redirect(back) })
})
// Completed: always asks first, whatever state the issue is in.
router.get('/WaterManagementC14/issue-complete', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const sbi = String(req.query.sbi || '')
  const base = waterC14Ranked(req)
  const rows = waterC14IssueRows(base, sbi)
  if (!rows.length) return res.redirect('/WaterManagementC14/caselist?tab=dedupe')
  const d = waterC14Session(req)
  if (d.waterC14IssueState[sbi] === 'complete') return res.redirect('/WaterManagementC14/issue?sbi=' + sbi)
  res.render('WaterManagementC14/issue-complete', { openIssues: waterC14Issues(req, base).filter(function (j) { return j.state !== 'done' }).length, sbi: sbi, business: base.answers.waterBusinessName(rows[0]), count: rows.length })
})
router.post('/WaterManagementC14/issue-complete', function (req, res) {
  const sbi = String(req.body.sbi || '')
  const d = waterC14Session(req)
  const rows = waterC14IssueRows(waterC14Ranked(req), sbi)
  if (rows.length && d.waterC14IssueState[sbi] !== 'complete') {
    d.waterC14IssueState[sbi] = 'complete'
    // The note is optional: nothing is recorded without one.
    const text = String(req.body.resolveNote || '').replace(/\r\n/g, '\n').trim()
    if (text) {
      const now = new Date()
      const rec = { id: String(now.getTime()), ts: now.getTime(), display: waterC14Stamp(now), iso: now.toISOString(), reason: 'Marked as completed', note: text, by: waterC14Author(d, sbi), kind: 'resolved' }
      rows.forEach(function (row) { d.waterC14Notes[row.id] = [Object.assign({}, rec)].concat(d.waterC14Notes[row.id] || []) })
      d.waterC14GroupNotes[sbi] = [Object.assign({}, rec)].concat(d.waterC14GroupNotes[sbi] || [])
    }
  }
  req.session.save(function () { res.redirect('/WaterManagementC14/caselist?tab=dedupe') })
})
// Start page for the Water grant: budget stats and bar, the number of cleaning issues, a link to the tabbed page.
router.get('/WaterManagementC14/start', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const view = waterC14View(req)
  const counts = { new: 0, started: 0, done: 0, recheck: 0 }
  view.issues.forEach(function (j) { counts[j.state] = (counts[j.state] || 0) + 1 })
  res.render('WaterManagementC14/start', { view: view, counts: counts })
})
router.get('/WaterManagementC14/caselist', function (req, res) {
  res.set('Cache-Control', 'no-store')
  res.render('WaterManagementC14/caselist', { view: waterC14View(req), assignError: req.query.assignError === '1' })
})

// Progress list: moves every application currently within the budget (the budget the
// caseworker has set on the page) to Progressed. Confirmation page first.
// Download the modelled list as a CSV: every case in ranking order with the budget line the page is
// showing (budget, attrition and pass score come from the page, as they do for Progress list).
router.get('/WaterManagementC14/ranking.csv', function (req, res) {
  const base = waterC14Ranked(req)
  const plan = waterC14WithinBudget(base, waterC14BudgetParam(req.query.budget), waterC14AttritionParam(req.query.attrition, waterC14MaxAttrition()), waterC14PassParam(req.query.pass), waterC14MaxAttrition())
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Rank', 'Case ID', 'SBI', 'Score (%)', 'Grant value', 'Capped value', 'Cumulative value', 'Date', 'Status', 'Within the budget line'].map(q).join(',')]
  base.rows.filter(waterC14InModel).forEach(function (r) {
    const inLine = r.live && plan.minScore !== null && r.score >= plan.minScore
    lines.push([r.rank, r.id, r.sbi, r.score, r.originalValue, r.capped ? r.value : '', r.cumulative === null ? '' : r.cumulative, r.date, r.status, r.live ? (inLine ? 'Yes' : 'No') : ''].map(q).join(','))
  })
  lines.push('')
  lines.push([q('Total budget'), q(plan.budget), q('Allocated'), q(plan.allocated), q('Minimum score'), q(plan.minScore === null ? '' : plan.minScore)].join(','))
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="scoring-and-ranking.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.get('/WaterManagementC14/progress-list', function (req, res) {
  res.set('Cache-Control', 'no-store')
  const plan = waterC14WithinBudget(waterC14Ranked(req), waterC14BudgetParam(req.query.budget), waterC14AttritionParam(req.query.attrition, waterC14MaxAttrition()), waterC14PassParam(req.query.pass), waterC14MaxAttrition())
  const issues = waterC14Issues(req, waterC14Ranked(req))
  const open = issues.filter(function (j) { return j.state !== 'done' })
  res.render('WaterManagementC14/progress-list', { openIssues: open.length, totalIssues: issues.length, plan: plan, budgetDisplay: wdGbp(plan.budget), allocatedDisplay: wdGbp(plan.allocated), unspentDisplay: wdGbp(Math.abs(plan.unspent)) })
})
// CSV of the applications the confirmation page is about to progress (same budget, attrition, pass and minimum score).
router.get('/WaterManagementC14/progress-list.csv', function (req, res) {
  const base = waterC14Ranked(req)
  const plan = waterC14WithinBudget(base, waterC14BudgetParam(req.query.budget), waterC14AttritionParam(req.query.attrition, waterC14MaxAttrition()), waterC14PassParam(req.query.pass), waterC14MaxAttrition())
  const q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"' }
  const lines = [['Rank', 'Case ID', 'SBI', 'Business', 'Score (%)', 'Value (GBP)', 'Capped value (GBP)', 'Cumulative value (GBP)', 'Date', 'Reservoir', 'Water storage tank', 'Distribution main', 'Total item cost (GBP)', 'Items'].join(',')]
  plan.toProgress.forEach(function (r) {
    const it = base.answers.waterApplication(r).items
    lines.push([r.rank, r.id, r.sbi, q(base.answers.waterBusinessName(r)), r.score, r.originalValue, r.capped ? r.value : '', r.cumulative, q(r.date), q(it.reservoir || ''), q(it.tank || ''), q(it.main || ''), it.rawTotal, q((it.lines || []).join(';\n'))].join(','))
  })
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="applications-to-progress.csv"')
  res.send('\ufeff' + lines.join('\r\n') + '\r\n')
})
router.post('/WaterManagementC14/progress-list', function (req, res) {
  const plan = waterC14WithinBudget(waterC14Ranked(req), waterC14BudgetParam(req.body.budget), waterC14AttritionParam(req.body.attrition, waterC14MaxAttrition()), waterC14PassParam(req.body.pass), waterC14MaxAttrition())
  const d = waterC14Session(req)
  d.waterC14Progressed = d.waterC14Progressed || {}
  const now = new Date()
  plan.toProgress.forEach(function (r) {
    d.waterC14Progressed[r.id] = { ts: now.getTime(), display: waterC14Stamp(now), iso: now.toISOString(), by: waterC14Author(d, r.sbi), budget: plan.budget, attrition: plan.attrition }
  })
  d.waterC14ListFlash = { count: plan.toProgress.length, budget: wdGbp(plan.budget), attrition: plan.attrition, minScore: plan.minScore }
  // Save before redirecting (the kit writes session files after the redirect goes out).
  req.session.save(function () { res.redirect('/WaterManagementC14/caselist?tab=ranking') })
})

// Application page for a case on the list (one accordion section per application
// question). All the made-up answers and scores come from
// data/water-management-answers.js, which also drives the caselist Score column.
const waterC14AnswersPath = path.join(__dirname, 'data', 'water-management-c14-answers.js')
// Old standalone application URL: every application is a case now, so open its tab.
router.get('/WaterManagementC14/application', function (req, res) {
  res.redirect('/WaterManagementC14/case/application?id=' + encodeURIComponent(req.query.id || ''))
})

// ============================================================
// Water management CASES (every one of the 200 applications).
// A case has Tasks / Application / Timeline / Notes, in the Grasslands order.
//   Tasks: a task list with ONE task, "Check for duplication" (decision: No duplicate ->
//   status Complete, Duplicate -> red Duplicate tag), then an Outcome with three options -
//   Remove application, Withdraw application, Progress application. An outcome does not
//   need the task to be done first (it can be done offline). Picking one reveals its
//   mandatory note on this Tasks screen; Continue opens a confirmation page showing the
//   note, and Confirm records it. An outcome is final: the case reloads as "Case removed / withdrawn /
//   progressed" with a success banner (shown once).
// Kept in the session:
//   data.waterC14Dup[id]       = { decision: 'duplicate' | 'no-duplicate', ts, display, iso, by }
//   data.waterC14Removed[id]   = outcome record  -> status Rejected
//   data.waterC14Rejected[id]  = outcome record  -> status Rejected as duplicate
//   data.waterC14WithdrawnDup[id] -> Withdrawn as duplicate;  data.waterC14Returned[id] -> Returned to customer
//   data.waterC14Withdrawn[id] = outcome record  -> status Withdrawn
//   data.waterC14Progressed[id]= outcome record (or a bulk record from Progress list, no note)
//   data.waterC14Notes[id]     = [ { id, ts, display, iso, reason, note, by, kind } ]  newest first
// outcome record = { ts, display, iso, by, note, noteId }
// ============================================================
const WATERC14_USER = 'A Jones'
const WATERC14_OUTCOMES = {
  withdraw: {
    store: 'waterC14Withdrawn', kind: 'withdrawn', menu: 'Withdraw application', menuHint: 'The applicant has withdrawn it. Takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to withdraw this application?',
    bullets: ['mark it as withdrawn', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for withdrawing this application.',
    button: 'Confirm withdrawal', error: 'Enter a note explaining why this application is being withdrawn',
    reason: 'Application withdrawn', title: 'Case withdrawn', done: 'withdrawn',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Withdrawn'
  },
  withdrawdup: {
    store: 'waterC14WithdrawnDup', kind: 'withdrawn-duplicate', menu: 'Withdraw as duplicate', menuHint: 'The applicant has withdrawn it because it is a duplicate. Takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to withdraw this application as a duplicate?',
    bullets: ['mark it as withdrawn as a duplicate', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for withdrawing this application as a duplicate.',
    button: 'Confirm withdrawal', error: 'Enter a note explaining why this application is being withdrawn as a duplicate',
    reason: 'Application withdrawn as a duplicate', title: 'Case withdrawn as a duplicate', done: 'withdrawn as a duplicate',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Withdrawn'
  },
  reject: {
    store: 'waterC14Removed', kind: 'rejected', menu: 'Reject application', menuHint: 'Rejects it, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to reject this application?',
    bullets: ['reject the application', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for rejecting this application.',
    button: 'Confirm rejection', error: 'Enter a note explaining why you are rejecting this application',
    reason: 'Application rejected', title: 'Case rejected', done: 'rejected',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Rejected'
  },
  rejectdup: {
    store: 'waterC14Rejected', kind: 'rejected-duplicate', menu: 'Reject as duplicate', menuHint: 'Rejects it as a duplicate, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to reject this application as a duplicate?',
    bullets: ['reject it as a duplicate', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for rejecting this application as a duplicate.',
    button: 'Confirm rejection', error: 'Enter a note explaining why you are rejecting this application as a duplicate',
    reason: 'Application rejected as a duplicate', title: 'Case rejected as a duplicate', done: 'rejected as a duplicate',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Rejected'
  },
  return: {
    store: 'waterC14Returned', kind: 'returned', menu: 'Return to customer', menuHint: 'Sends it back to the customer, takes it out of scoring and ranking and closes the case',
    heading: 'Are you sure you want to return this application to the customer?',
    bullets: ['return the application to the customer', 'take it out of scoring and ranking', 'close the case'],
    noteLabel: 'Explain this decision',
    hint: 'You must include a reason for returning this application to the customer.',
    button: 'Confirm return', error: 'Enter a note explaining why you are returning this application to the customer',
    reason: 'Application returned to customer', title: 'Case returned to customer', done: 'returned to the customer',
    after: 'It no longer counts in scoring and ranking. Your note has been saved.',
    summary: 'Returned'
  },
  // Not a decision a caseworker can make: only used to describe a case moved on by the bulk Progress list.
  progress: { store: 'waterC14Progressed', kind: 'progressed', title: 'Case progressed', done: 'progressed', after: 'It has moved to the next stage.', summary: 'Progressed' }
}
// The decisions offered on a case, in the order shown.
const WATERC14_MENU = ['withdraw', 'reject', 'return']
// Who a note or decision is recorded against: the person the SBI's issue is assigned to, otherwise the signed-in user.
function waterC14Author (d, sbi) {
  return (d.waterC14Who || {})[sbi] || WATERC14_USER
}
function waterC14Stamp (d) {
  const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  let h = d.getHours()
  const ap = h >= 12 ? 'pm' : 'am'
  h = h % 12 || 12
  return d.getDate() + ' ' + m[d.getMonth()] + ' ' + d.getFullYear() + ' at ' + h + ':' + String(d.getMinutes()).padStart(2, '0') + ap
}
function waterC14Session (req) {
  const d = req.session.data
  d.waterC14Rejected = d.waterC14Rejected || {}
  d.waterC14Capped = d.waterC14Capped || {}
  d.waterC14IssueState = d.waterC14IssueState || {}
  d.waterC14Removed = d.waterC14Removed || {}
  d.waterC14WithdrawnDup = d.waterC14WithdrawnDup || {}
  d.waterC14Returned = d.waterC14Returned || {}
  d.waterC14Withdrawn = d.waterC14Withdrawn || {}
  d.waterC14Progressed = d.waterC14Progressed || {}
  d.waterC14Notes = d.waterC14Notes || {}
  d.waterC14GroupNotes = d.waterC14GroupNotes || {} // customer contacts and resolve notes by SBI, newest first
  return d
}
// Context for a case page (any of the 200 applications), or null for an unknown ID.
function waterC14CaseCtx (req, id) {
  delete require.cache[require.resolve(waterC14CasesPath)]
  delete require.cache[require.resolve(waterC14AnswersPath)]
  const answers = require(waterC14AnswersPath)
  const cases = waterC14ScenarioCases(req)
  const c = cases.find(function (x) { return x.id === id })
  if (!c) return null
  const d = waterC14Session(req)
  const maps = waterC14Maps(req)
  const windowClosed = d.waterC14Window === 'closed'
  const others = cases.filter(function (x) { return x.sbi === c.sbi && (!x.closedOnly || windowClosed) }).map(function (x) {
    const st = waterC14StatusOf(x, maps)
    // likely: the same score and grant value as this case (from the data, so it does not
    // change when a case is removed and shows as 0%)
    return { id: x.id, isThis: x.id === id, status: st, tag: WATERC14_STATUS_TAG[st] }
  })
  const caseStatus = waterC14StatusOf(c, maps)
  // The one outcome record this case has, if any (a bulk Progress list record has no note).
  let outcome = null
  const typeOf = { 'Rejected as duplicate': 'rejectdup', 'Rejected': 'reject', 'Returned to customer': 'return', 'Withdrawn as duplicate': 'withdrawdup', 'Progressed': 'progress' }
  if (typeOf[caseStatus]) outcome = Object.assign({ type: typeOf[caseStatus] }, d[WATERC14_OUTCOMES[typeOf[caseStatus]].store][id])
  else if (caseStatus === 'Withdrawn' && d.waterC14Withdrawn[id]) outcome = Object.assign({ type: 'withdraw' }, d.waterC14Withdrawn[id])
  if (outcome && outcome.budget) outcome.budgetDisplay = wdGbp(outcome.budget)
  return {
    c: c, profile: answers.waterProfileFor(c), others: others, caseStatus: caseStatus,
    final: caseStatus !== 'Application received', outcome: outcome,
    seededWithdrawn: caseStatus === 'Withdrawn' && !d.waterC14Withdrawn[id],
    notes: d.waterC14Notes[id] || []
  }
}
function waterC14CaseOr (req, res, id) {
  res.set('Cache-Control', 'no-store')
  const ctx = waterC14CaseCtx(req, id)
  if (!ctx) res.redirect('/WaterManagementC14/caselist')
  return ctx
}
function waterC14GoTasks (res, id, extra) { res.redirect('/WaterManagementC14/case/tasks?id=' + id + (extra || '')) }

router.get('/WaterManagementC14/case/tasks', function (req, res) {
  const ctx = waterC14CaseOr(req, res, req.query.id)
  if (!ctx) return
  waterC14RenderTasks(req, res, ctx)
})
function waterC14RenderTasks (req, res, ctx, extra) {
  const d = waterC14Session(req)
  // The success banner belongs to the redirect straight after an outcome: show it once,
  // then clear the flag (and the page is no-store so Back never replays it).
  ctx.justDone = d.waterC14Flash === ctx.c.id
  delete d.waterC14Flash
  ctx.outcomeError = req.query.error === 'outcome'
  ctx.outcomes = WATERC14_OUTCOMES
  ctx.menu = WATERC14_MENU
  ctx.formType = ''      // the outcome picked when the form is shown again with an error
  ctx.formNotes = {}     // the notes typed so far, by outcome
  ctx.noteError = ''     // the outcome whose note is missing
  Object.assign(ctx, extra || {})
  res.render('WaterManagementC14/case/tasks', ctx)
}

// ----- the three outcomes -----
// 1. On Tasks the caseworker picks an outcome; each option reveals its note field (the
//    note is mandatory). 2. A confirmation page shows what will happen and the note.
//    3. Confirm records it. The chosen outcome + note wait in data.waterC14Pending[id].
router.post('/WaterManagementC14/case/outcome-choose', function (req, res) {
  const ctx = waterC14CaseOr(req, res, req.body.id)
  if (!ctx) return
  if (ctx.final) return waterC14GoTasks(res, ctx.c.id)
  const notes = {}
  WATERC14_MENU.forEach(function (k) { notes[k] = req.body['note-' + k] || '' })
  const type = req.body.type
  if (WATERC14_MENU.indexOf(type) === -1) return waterC14RenderTasks(req, res, ctx, { outcomeError: true, formNotes: notes })
  const text = String(notes[type]).trim()
  if (!text) return waterC14RenderTasks(req, res, ctx, { formType: type, formNotes: notes, noteError: type })
  const d = waterC14Session(req)
  d.waterC14Pending = d.waterC14Pending || {}
  d.waterC14Pending[ctx.c.id] = { type: type, note: text }
  req.session.save(function () { res.redirect('/WaterManagementC14/case/outcome?id=' + ctx.c.id) })
})
router.get('/WaterManagementC14/case/outcome', function (req, res) {
  const ctx = waterC14CaseOr(req, res, req.query.id)
  if (!ctx) return
  const pending = (waterC14Session(req).waterC14Pending || {})[ctx.c.id]
  if (ctx.final || !pending) return waterC14GoTasks(res, ctx.c.id)
  ctx.type = pending.type
  ctx.o = WATERC14_OUTCOMES[pending.type]
  ctx.note = pending.note
  res.render('WaterManagementC14/case/outcome', ctx)
})
router.post('/WaterManagementC14/case/outcome', function (req, res) {
  const ctx = waterC14CaseOr(req, res, req.body.id)
  if (!ctx) return
  const d = waterC14Session(req)
  const pending = (d.waterC14Pending || {})[ctx.c.id]
  if (ctx.final || !pending) return waterC14GoTasks(res, ctx.c.id)
  const o = WATERC14_OUTCOMES[pending.type]
  const now = new Date()
  const noteId = String(now.getTime())
  const rec = { ts: now.getTime(), display: waterC14Stamp(now), iso: now.toISOString(), by: waterC14Author(d, ctx.c.sbi), note: pending.note, noteId: noteId }
  d[o.store][ctx.c.id] = rec
  d.waterC14Notes[ctx.c.id] = [{ id: noteId, ts: rec.ts, display: rec.display, iso: rec.iso, reason: o.reason, note: pending.note, by: waterC14Author(d, ctx.c.sbi), kind: o.kind }].concat(d.waterC14Notes[ctx.c.id] || [])
  delete d.waterC14Pending[ctx.c.id]
  d.waterC14Flash = ctx.c.id
  // The kit keeps sessions in files and writes them AFTER the redirect headers have
  // gone out, so the next request could arrive before the outcome is stored. Save
  // first, then redirect.
  req.session.save(function () { waterC14GoTasks(res, ctx.c.id) })
})
router.get('/WaterManagementC14/case/remove', function (req, res) {
  waterC14GoTasks(res, encodeURIComponent(req.query.id || ''))
})


// ----- the other tabs -----
router.get('/WaterManagementC14/case/application', function (req, res) {
  const ctx = waterC14CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementC14/case/application', Object.assign(ctx, require(waterC14AnswersPath).waterApplication(ctx.c)))
})
router.get('/WaterManagementC14/case/timeline', function (req, res) {
  const ctx = waterC14CaseOr(req, res, req.query.id)
  if (!ctx) return
  const c = ctx.c
  // Application received: the case's date at a made-up working-hours time.
  const h = ((c.seed * 2654435761) >>> 0) >>> 9
  const recv = new Date(grassDateVal(c.date))
  recv.setHours(8 + h % 9, (h >>> 4) % 60)
  const titles = { capped: 'Capped value set', 'rejected-duplicate': 'Application rejected as a duplicate', rejected: 'Application rejected', 'withdrawn-duplicate': 'Application withdrawn as a duplicate', returned: 'Application returned to customer', withdrawn: 'Application withdrawn', progressed: 'Application progressed', note: 'Note added', contacted: 'Customer contacted', resolved: 'Marked as completed' }
  const events = ctx.notes.map(function (n) {
    return { title: titles[n.kind] || 'Note added', by: n.by, ts: n.ts, display: n.display, iso: n.iso, noteId: n.id }
  })
  // Progressed in bulk by Progress list (no note).
  if (ctx.outcome && ctx.outcome.type === 'progress' && !ctx.outcome.noteId) {
    events.push({ title: 'Application progressed', by: ctx.outcome.by, ts: ctx.outcome.ts, display: ctx.outcome.display, iso: ctx.outcome.iso })
  }
  if (ctx.seededWithdrawn) {
    // Withdrawn by the applicant a few days after it was received (made up from the ID).
    const w = new Date(recv.getTime() + (3 + (h >>> 3) % 20) * 86400000)
    w.setHours(9 + (h >>> 7) % 8, (h >>> 11) % 60)
    events.push({ title: 'Application withdrawn', by: 'the applicant', ts: w.getTime(), display: waterC14Stamp(w), iso: w.toISOString() })
  }
  events.push({ title: 'Application received', by: 'the applicant', ts: recv.getTime(), display: waterC14Stamp(recv), iso: recv.toISOString() })
  events.sort(function (a, b) { return b.ts - a.ts })
  ctx.events = events
  res.render('WaterManagementC14/case/timeline', ctx)
})
router.get('/WaterManagementC14/case/notes', function (req, res) {
  const ctx = waterC14CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementC14/case/notes', ctx)
})
router.get('/WaterManagementC14/case/add-note', function (req, res) {
  const ctx = waterC14CaseOr(req, res, req.query.id)
  if (!ctx) return
  res.render('WaterManagementC14/case/add-note', ctx)
})
router.post('/WaterManagementC14/case/add-note', function (req, res) {
  const ctx = waterC14CaseOr(req, res, req.body.id)
  if (!ctx) return
  const text = String(req.body.noteText || '').trim()
  if (!text) {
    ctx.error = 'Enter a note'
    return res.render('WaterManagementC14/case/add-note', ctx)
  }
  const d = waterC14Session(req)
  const now = new Date()
  d.waterC14Notes[ctx.c.id] = [{ id: String(now.getTime()), ts: now.getTime(), display: waterC14Stamp(now), iso: now.toISOString(), reason: 'Note added', note: text, by: waterC14Author(d, ctx.c.sbi), kind: 'note' }].concat(d.waterC14Notes[ctx.c.id] || [])
  req.session.save(function () { res.redirect('/WaterManagementC14/case/notes?id=' + ctx.c.id) })
})
