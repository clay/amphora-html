'use strict';

const mediaService = require('./media'),
  clayUtils = require('clayutils'),
  styleguide = require('./styleguide'),
  setup = require('./setup'),
  cloneDeep = require('./clone-deep'),
  { assign, pick, toList } = require('./utils');

let { getIndices, getSchemaPath, getComponentPath, getLayoutPath } = require('amphora-fs'),
  log = require('./log').setup({ file: __filename }),
  hbs, ENV_VARS;

/**
 * Applies `render` hooks.
 * Render hooks each return `data` or a Promise for `data`.
 *
 * @param {String} ref
 * @param {Object} data
 * @param {Object} locals
 * @returns {Promise<Object>} data
 */
async function applyRenderHooks(ref, data, locals) {
  // skip render hooks in edit mode
  if (locals.edit) {
    return data;
  }

  const plugins = setup.plugins.filter((plugin) => plugin.render);
  // with no data, the first plugin stands in for it and its hook is skipped,
  // as Bluebird's reduce did (a model.js `render` that returns nothing gets here)
  let val = data === undefined ? await plugins.shift() : await data;

  for (const plugin of plugins) {
    val = await plugin.render(ref, val, locals);
  }

  return val;
}

/**
 * Applies `postRender` hooks.
 * Post Render hooks each returns `html`.
 *
 * @param {String} ref
 * @param {Object} locals
 * @param {Object} res
 * @param {String} self  Clay ref of the component being rendered, e.g.
 *   "site.com/_components/article/instances/foo"
 * @returns {Function}
 */
function applyPostRenderHooks(ref, locals, res, self) {
  return (html) => {

    // skip postRender hooks in edit mode
    if (locals.edit) {
      return html;
    }

    return setup.plugins.filter((plugin) => plugin.postRender)
      .reduce((prev, plugin) => {
        return Promise.resolve(prev)
          .then((val) => Promise.resolve(plugin.postRender(ref, val, locals, res, self))
            // a hook that returns nothing passes the html through unchanged
            .then((out) => out === undefined ? val : out));
      }, html);
  };
}

/**
 * Given the state, find the root component, compose
 * the data into a structure Kiln will need and then
 * render the HTML
 *
 * @param  {Object} state
 * @return {Function<String>}
 */
function makeHtml(state) {
  return function (_data) {
    const template = state._layoutData ? clayUtils.getLayoutName(state._layoutData.uri) : clayUtils.getComponentName(state._self),
      rootPartial = hbs.partials[template];

    styleguide.setDefaultVariations(_data, state);

    if (!rootPartial) {
      throw new Error(`Missing template for ${template}`);
    }

    // At the final stage of rendering we need to smoosh
    // all the data together with the state.
    assign(state, _data);

    // send clone of state/data to be used by kiln so kiln doesn't load component data that was mutated by hbs templates
    if (state.locals.edit) {
      state._componentData = cloneDeep(_data);
    }

    return rootPartial(state);
  };
}

/**
 * The styleguide of the site, `_default` when it has none
 *
 * @param  {Object} meta
 * @return {String}
 */
function getStyleguideName(meta) {
  const name = meta.locals?.site?.styleguide;

  return name === undefined ? '_default' : name;
}

/**
 * Construct the object that is needed by Kiln for rendering in
 * edit mode. Requires reading from the file system.
 *
 * @param  {Object} data
 * @param  {Object} meta
 * @return {Object}
 */
function makeState(data, meta) {
  var initialState = {},
    indices = getIndices(meta._layoutRef || meta._ref, data),
    componentList = indices && indices.components || [];

  let layoutName;

  // Make an affordance for _self, which was conistently implemented in Amphora pre-v7.
  initialState._self = meta._ref;
  initialState._components = componentList;

  if (meta._layoutRef) {
    layoutName = clayUtils.getLayoutName(meta._layoutRef);
    initialState._layoutData = { name: layoutName, uri: meta._layoutRef };

    if (meta.locals.edit) {
      initialState._layoutData.schema = getSchemaPath(getLayoutPath(layoutName));
    }
  }

  // grab the component variations and make available via the state
  // note: if styleguide isn't set, this gets variations from the '_default' styleguide
  initialState._componentVariations = styleguide.getVariations(getStyleguideName(meta));

  if (meta.locals.edit) {
    initialState._envVars = ENV_VARS;
    initialState._componentSchemas = toList(componentList).map((name) => {
      return { name, schema: getSchemaPath(getComponentPath(name)) };
    });
  }

  return Object.assign(initialState, pick(meta, ['locals', '_layoutRef']));
}

/**
 * 1. Apply render hooks
 * 2. Get the HTML string
 * 3. Add in scripts/styles
 * 4. Terminate the response
 * 5. Log the status
 *
 * @param  {Object} data
 * @param  {Object} meta
 * @param  {Object} res
 * @return {Promise}
 */
function render(data, meta, res) {
  const hrStart = process.hrtime();
  var state = makeState(data, meta);

  return applyRenderHooks(state._layoutRef || state.self, data, state.locals)
    .then(makeHtml(state))
    .then(mediaService.injectScriptsAndStyles(state))
    .then(applyPostRenderHooks(state._layoutRef || state.self, state.locals, res, meta._ref))
    .then(result => {
      res.type('text/html');
      res.send(result);
    })
    .then(logTime(hrStart, 'rendered route', state.locals.url))
    .catch(err => {
      log('error', err.message, { stack: err.stack });
      res.status(500);
      res.send(err);
    });
}

/**
 * Log the render time
 *
 * @param  {Object} hrStart
 * @param  {String} msg
 * @param  {String} route
 * @return {Function}
 */
function logTime(hrStart, msg, route) {
  return () => {
    const diff = process.hrtime(hrStart),
      ms = Math.floor((diff[0] * 1e9 + diff[1]) / 1000000);

    log('info', `${msg}: ${route} (${ms}ms)`, {
      renderTime: ms,
      route,
      type: 'html'
    });
  };
}

function configure({ editAssetTags, cacheBuster, modulepreload }) {
  const mediaOptions = editAssetTags && typeof editAssetTags === 'object'
    ? Object.assign({}, editAssetTags, modulepreload !== undefined ? { modulepreload } : {})
    : editAssetTags;

  mediaService.configure(mediaOptions, cacheBuster);
}

/**
 * Register the env vars so they can be passed
 * to Kiln in edit mode
 *
 * @param {Array} vars
 */
function addEnvVars(vars) {
  ENV_VARS = pick(process.env, vars);
  log('info', 'env vars registered with amphora html');
}


module.exports = render;
module.exports.configure = configure;
module.exports.addEnvVars = addEnvVars;
module.exports.setHbs = (val) => { hbs = val; };

// For testing
module.exports.setLog = (fakeLog) => { log = fakeLog; };
module.exports.makeState = makeState;
module.exports.setFsFns = ({getIndicesStub, getSchemaPathStub, getComponentPathStub }) => {
  getIndices = getIndicesStub;
  getSchemaPath = getSchemaPathStub;
  getComponentPath = getComponentPathStub;
};
