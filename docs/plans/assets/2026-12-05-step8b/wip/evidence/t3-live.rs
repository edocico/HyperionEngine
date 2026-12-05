            CommandType::SetColliderSensor => {
                // The types follow the sensor flag both ways: a solid again
                // gets Rapier's default back (`collision_types_for`).
                let is_sensor = cmd.payload[0] != 0;
                collider.set_sensor(is_sensor);
                collider.set_active_collision_types(collision_types_for(is_sensor));
            }
