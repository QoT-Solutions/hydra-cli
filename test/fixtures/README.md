# Test fixtures

Sample result files for the unit tests. Everything in them is **fake test data**:

- `surefire-flaky.xml` contains `password=hunter2` on purpose. It is a made-up credential inside a test failure
  message, used to show that such text is uploaded as written. It is not a real password.
- `xxe.xml` is an XML external entity (XXE) sample pointing at `file:///etc/passwd`. HYDRA refuses any file with
  a DOCTYPE; the sample is there to prove that. It is never resolved.
- Host names are `example.com` / `example.test`; ids and names are invented.

The token used in `../hydra-results.test.js` is fake as well: it has the shape of a HYDRA CI token but was
never issued and grants nothing.
