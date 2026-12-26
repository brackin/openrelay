// Watch a disposable fixture's SQL. Use the original prepare for EXPLAIN so it
// never observes itself. Tests that need bound parameters can explain later.
export function observeQueries(db, observe) {
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    observe(sql, (...params) => prepare('EXPLAIN QUERY PLAN ' + sql).all(...params));
    return prepare(sql);
  };
  return prepare;
}

export const planDetails = (rows) => rows.map((row) => row.detail);
export const planText = (rows) => planDetails(rows).join('\n');

// Keep one entry per matching statement, in preparation order.
export function capturePlans(db, matches, project = planText) {
  const plans = [];
  observeQueries(db, (sql, explain) => {
    if (matches(sql)) plans.push(project(explain()));
  });
  return plans;
}
