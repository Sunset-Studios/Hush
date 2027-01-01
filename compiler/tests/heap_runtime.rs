#[path = "../src/application/heap_runtime.rs"]
mod heap_runtime;
use heap_runtime::*;

#[test]
fn trace_edges_and_move_tail_into_holes() {
    for compact in [true, false] {
        let mut rows = [0, 0, 1, 0, 2, 0, 3, 1, 4, 0];
        let mut handles = [1, 2, 3, 4];
        let mut links = [2, 10, 1, 10, 4, 10, 3, 10];
        let mut pools = [Pool {
            rows: &mut rows,
            handles: &mut handles,
            stride: 2,
            root: Some(1),
        }];
        let mut edges = [Edges {
            pool: 0,
            degree: 1,
            pairs: &mut links,
        }];
        assert_eq!(
            collect(&mut pools, &mut edges, &[], compact),
            [2, 2, if compact { 2 } else { 0 }]
        );
        assert_eq!(links, [0, 0, 0, 0, 4, 10, 3, 10]);
        assert_eq!(handles, if compact { [0, 0, 1, 2] } else { [0, 0, 3, 4] });
        assert_eq!(
            rows,
            if compact {
                [0, 0, 3, 1, 4, 0, 0, 0, 0, 0]
            } else {
                [0, 0, 0, 0, 0, 0, 3, 1, 4, 0]
            }
        );
    }
}
