Plan a native operation from the request and the supplied public C header. Select public function names only. Return ONE JSON object with exactly these keys:
"calls": array of C function names in execution order, excluding cleanup. Use the smallest sequence satisfying the request. Use memory APIs for text. No debug prints, file I/O, callbacks in this list or unrelated calls.
"cleanup": array of destructor function names for allocated handles, or [].
"success": integer status meaning success for a callback API, otherwise 0.
"callback_return": integer the callback must return to continue, otherwise 0.
Only use declared identifiers. The compiler infers arguments, handle lifetimes and callback types. Never write C or include parameter lists.
